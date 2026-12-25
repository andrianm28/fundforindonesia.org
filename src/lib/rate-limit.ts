import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Database } from '@/db';
import { isDrizzle } from '@/db/reader';
import type { PrismaClient } from '@/generated/prisma/client';

/**
 * A fixed-window counter in Postgres, shared by every replica (csr-06b). One
 * statement does the work -- INSERT .. ON CONFLICT DO UPDATE .. RETURNING --
 * so two simultaneous requests cannot both read the same count: the row lock
 * the conflict takes serialises them and each gets its own number. Memory in
 * the process would not hold across instances; a read-then-write would race.
 *
 * Built for Partnership Inquiries first, but nothing here is specific to them:
 * the next public endpoint (guest Donation submission) takes a new `scope`.
 * Every attempt counts, allowed or not, so a flood stays refused.
 *
 * Fixed windows: a client can spend its limit at the end of one window and
 * again at the start of the next, so the real burst bound is up to 2x the
 * limit across a window boundary. Acceptable for spam control; a sliding
 * window would cost a read per request.
 */
export type RateLimitInput = {
  scope: string;
  /** Who is being counted, typically an address; stored only as a keyed hash. */
  subject: string;
  limit: number;
  windowSeconds: number;
  now?: Date;
};

export type RateLimitResult = { allowed: boolean; count: number; retryAfterSeconds: number };

const RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * A Drizzle client, or the Prisma one that POST /api/partnership-inquiries and
 * the receipt anonymise route (drizzle-migration 06) still pass; the Prisma
 * branches go when those move, at the latest with ticket 09.
 */
export type RateLimitClient = PrismaClient | DrizzleClient;
type DrizzleClient = Pick<Database, 'execute' | 'select'>;
const usesDrizzle = (client: RateLimitClient): client is DrizzleClient => isDrizzle(client);

export async function consumeRateLimit(client: RateLimitClient, input: RateLimitInput): Promise<RateLimitResult> {
  const now = input.now ?? new Date();
  const windowMs = input.windowSeconds * 1000;
  const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  const rows = await countAttempt(client, input.scope, hashSubject(input.subject), windowStart);
  const count = Number(rows[0].count);
  if (count === 1) {
    // A new bucket: the cheap moment to drop this scope's long-past windows.
    // Best-effort: the count is already settled, and a failed cleanup must
    // not turn a counted request into an error. The next new bucket retries.
    try {
      await dropOldWindows(client, input.scope, new Date(now.getTime() - RETENTION_MS));
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'rate_limit_cleanup_failed',
          scope: input.scope,
          error: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000));
  return { allowed: count <= input.limit, count, retryAfterSeconds };
}

// The two statements, once per client, word for word the same. A Drizzle
// `sql` template hands a Date to the driver, which would write it in the
// process's local time into a column with no time zone, so it gets the UTC
// string instead, as Prisma does on its own.
async function countAttempt(client: RateLimitClient, scope: string, subjectHash: string, windowStart: Date) {
  if (usesDrizzle(client)) {
    const result = await client.execute<{ count: number }>(sql`
    INSERT INTO "RateLimitBucket" ("scope", "subjectHash", "windowStart", "count")
    VALUES (${scope}, ${subjectHash}, ${windowStart.toISOString()}, 1)
    ON CONFLICT ("scope", "subjectHash", "windowStart")
    DO UPDATE SET "count" = "RateLimitBucket"."count" + 1
    RETURNING "count"`);
    return result.rows;
  }
  return client.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitBucket" ("scope", "subjectHash", "windowStart", "count")
    VALUES (${scope}, ${subjectHash}, ${windowStart}, 1)
    ON CONFLICT ("scope", "subjectHash", "windowStart")
    DO UPDATE SET "count" = "RateLimitBucket"."count" + 1
    RETURNING "count"`;
}

async function dropOldWindows(client: RateLimitClient, scope: string, before: Date): Promise<void> {
  if (usesDrizzle(client)) {
    await client.execute(sql`
        DELETE FROM "RateLimitBucket"
        WHERE "scope" = ${scope} AND "windowStart" < ${before.toISOString()}`);
    return;
  }
  await client.$executeRaw`
        DELETE FROM "RateLimitBucket"
        WHERE "scope" = ${scope} AND "windowStart" < ${before}`;
}

// Outside production with no secret configured, a per-process random one: the
// buckets still work for a dev server, and no constant is committed.
let ephemeralSecret: string | undefined;

function hashSecret(): string {
  const configured = process.env.RATE_LIMIT_SECRET || process.env.NEXTAUTH_SECRET;
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('RATE_LIMIT_SECRET (or NEXTAUTH_SECRET) is not set');
  }
  ephemeralSecret ??= randomBytes(32).toString('hex');
  return ephemeralSecret;
}

/**
 * Keyed hash of a subject (an address). The raw address is never stored: a
 * dump of the bucket table shows 64 hex characters that cannot be reversed
 * without the secret, and the rows are deleted a day after their window.
 */
export function hashSubject(subject: string): string {
  // The configured secret is also used elsewhere (NEXTAUTH_SECRET), so it is
  // not the HMAC key itself: a purpose-bound key is derived from it first.
  const key = createHmac('sha256', hashSecret()).update('rate-limit-v1').digest();
  return createHmac('sha256', key).update(`rate-limit:${subject}`).digest('hex');
}
