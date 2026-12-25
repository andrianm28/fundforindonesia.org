import { afterAll, beforeAll } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Database } from '@/db';
import * as schema from '@/db/schema';
import { DEFAULT_OPERATIONS } from '@/lib/operations';
import { createRealDrizzleDb, TEST_DATABASE_URL, type RealDrizzleDb } from './real-drizzle-db';

/**
 * A real Postgres holding just what a public page reads (drizzle-migration 03):
 * the test names the rows that matter to it and everything they must point at
 * (Fundraiser, Partner Organisation, Donation) is filled in.
 *
 * The public readers build SQL, so a stand-in that hands back fixed rows would
 * prove nothing about which Campaigns a visitor sees. A file mocks `@/db` with
 * a holder and gives that holder to `setUpPublicWorld`:
 *
 *   const holder = vi.hoisted(() => ({ db: null as never }));
 *   vi.mock('@/db', () => ({ get db() { return holder.db; } }));
 *   const world = setUpPublicWorld('explore', holder);
 */

type Insert<T extends { $inferInsert: unknown }> = T['$inferInsert'];

export type CampaignSeed = Partial<Insert<typeof schema.campaign>> & { slug: string };
export type PrayerSeed = Partial<Insert<typeof schema.prayer>> & {
  id: string;
  campaignId: string;
  isAnonymous?: boolean;
  /** The Prayer's Donation; settled unless said otherwise. */
  paymentStatus?: string;
  /** Pays that Donation with a sandbox (beta) Payment. */
  sandbox?: boolean;
};
export type PaymentSeed = { campaignId: string; amount: number; sandbox: boolean; status?: 'PENDING' | 'PAID' | 'REFUNDED' };

export type WorldSeed = {
  users?: Array<{ id: string; name: string; avatar?: string | null }>;
  organisations?: Array<Partial<Insert<typeof schema.partnerOrganisation>> & { id: string }>;
  permits?: Array<Partial<Insert<typeof schema.fundraisingPermit>> & { id: string; partnerOrganisationId: string }>;
  kindAuthorisations?: Array<Partial<Insert<typeof schema.kindAuthorisation>> & { partnerOrganisationId: string }>;
  campaigns?: CampaignSeed[];
  categories?: Array<{ slug: string; name: string; order?: number }>;
  features?: Array<{ kind: 'PILIHAN' | 'UNGGULAN_KATEGORI'; campaignId: string; position: number }>;
  prayers?: PrayerSeed[];
  highlights?: Array<{ prayerId: string; position: number }>;
  payments?: PaymentSeed[];
  settings?: Array<{ key: string; value: unknown }>;
  /** Shorthand for an operations row whose only change is the zakat switch. */
  zakatOn?: boolean;
};

const FUNDRAISER = 'fundraiser';

async function insertAll(db: Database, seed: WorldSeed): Promise<void> {
  // Each Partner Organisation is its own linked account (a unique column).
  const organisations = (seed.organisations ?? []).map((o) => ({
    name: o.id,
    fundraiserId: `account-${o.id}`,
    registeredById: FUNDRAISER,
    ...o,
  }));
  const userIds = new Set([
    FUNDRAISER,
    ...(seed.campaigns ?? []).flatMap((c) => (c.creatorId ? [c.creatorId] : [])),
    ...organisations.map((o) => o.fundraiserId),
    ...(seed.prayers ?? []).flatMap((p) => (p.userId ? [p.userId] : [])),
  ]);
  const named = new Map((seed.users ?? []).map((u) => [u.id, u]));
  for (const id of named.keys()) userIds.add(id);
  await db.insert(schema.user).values(
    [...userIds].map((id) => ({
      id,
      name: named.get(id)?.name ?? `Nama ${id}`,
      avatar: named.get(id)?.avatar ?? null,
      emailCiphertext: `cipher-${id}`,
      emailKeyId: 'enc-test',
      emailHmac: `hmac-${id}`,
      emailHmacKeyId: 'hmac-test',
    })),
  );

  if (organisations.length) await db.insert(schema.partnerOrganisation).values(organisations);
  if (seed.permits?.length) {
    await db.insert(schema.fundraisingPermit).values(
      seed.permits.map((p) => ({
        number: `SK-${p.id}`,
        issuer: 'Kementerian Sosial',
        kinds: ['DONATION' as const],
        validFrom: new Date('2026-01-01T00:00:00Z'),
        validTo: new Date('2026-12-31T00:00:00Z'),
        recordedById: FUNDRAISER,
        ...p,
      })),
    );
  }
  if (seed.kindAuthorisations?.length) {
    await db.insert(schema.kindAuthorisation).values(
      seed.kindAuthorisations.map((k) => ({
        kind: 'ZAKAT' as const,
        documentReference: 'SK-Z',
        validFrom: new Date('2026-01-01T00:00:00Z'),
        validTo: new Date('2026-12-31T00:00:00Z'),
        grantedById: FUNDRAISER,
        ...k,
      })),
    );
  }
  if (seed.categories?.length) {
    await db.insert(schema.category).values(seed.categories.map((c) => ({ icon: 'x', ...c })));
  }
  if (seed.campaigns?.length) {
    await db.insert(schema.campaign).values(
      seed.campaigns.map((c) => ({
        id: c.slug,
        title: c.slug,
        description: 'deskripsi',
        story: 'cerita',
        coverImage: '/cover.jpg',
        targetAmount: 50_000_000,
        category: 'kesehatan',
        creatorId: FUNDRAISER,
        lifecycleStatus: 'ACTIVE' as const,
        ...c,
      })),
    );
  }
  if (seed.features?.length) {
    await db.insert(schema.campaignFeature).values(seed.features.map((f) => ({ markedById: FUNDRAISER, ...f })));
  }
  if (seed.prayers?.length) {
    await db.insert(schema.donation).values(
      seed.prayers.map((p) => ({
        id: `donation-${p.id}`,
        amount: 10_000,
        paymentMethod: 'qris',
        campaignId: p.campaignId,
        donorId: p.userId ?? null,
        isAnonymous: p.isAnonymous ?? false,
        paymentStatus: p.paymentStatus ?? 'confirmed',
      })),
    );
    await db.insert(schema.prayer).values(
      seed.prayers.map((p) => ({ ...p, text: p.text ?? `doa ${p.id}`, donationId: `donation-${p.id}` })),
    );
    const sandbox = seed.prayers.filter((p) => p.sandbox);
    if (sandbox.length) {
      await db.insert(schema.payment).values(
        sandbox.map((p) => ({
          donationId: `donation-${p.id}`,
          provider: 'test',
          method: 'qris',
          providerRef: `ref-prayer-${p.id}`,
          amount: 10_000,
          status: 'PAID' as const,
          sandbox: true,
        })),
      );
    }
  }
  if (seed.highlights?.length) {
    await db.insert(schema.prayerHighlight).values(seed.highlights.map((h) => ({ markedById: FUNDRAISER, ...h })));
  }
  for (const [i, p] of (seed.payments ?? []).entries()) {
    await db.insert(schema.donation).values({
      id: `paid-${i}`,
      amount: p.amount,
      paymentMethod: 'qris',
      paymentStatus: 'confirmed',
      campaignId: p.campaignId,
    });
    await db.insert(schema.payment).values({
      donationId: `paid-${i}`,
      provider: 'test',
      method: 'qris',
      providerRef: `ref-${i}`,
      amount: p.amount,
      status: p.status ?? 'PAID',
      sandbox: p.sandbox,
    });
  }
  const settings = [...(seed.settings ?? [])];
  if (seed.zakatOn !== undefined) {
    settings.push({
      key: 'operations',
      value: { ...DEFAULT_OPERATIONS, zakat: { ...DEFAULT_OPERATIONS.zakat, enabled: seed.zakatOn } },
    });
  }
  if (settings.length) {
    await db.insert(schema.siteSetting).values(settings.map((s) => ({ updatedById: FUNDRAISER, ...s })));
  }
}

export type PublicWorld = {
  /** Empties the database and fills it with `seed`. */
  seed: (seed: WorldSeed) => Promise<void>;
  /** Runs `read` and returns the SQL it sent. */
  queriesOf: (read: () => Promise<unknown>) => Promise<string[]>;
};

/** Registers the database's setup and teardown for the file or `describe` it is called in. */
export function setUpPublicWorld(name: string, holder: { db: Database }): PublicWorld {
  let real: RealDrizzleDb | undefined;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    real = await createRealDrizzleDb(`world_${name}`);
    holder.db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  });

  return {
    async seed(seed) {
      await holder.db.execute(
        sql`TRUNCATE "User", "Category", "SiteSetting", "PartnerOrganisation", "Campaign", "Donation", "Payment" CASCADE`,
      );
      await insertAll(holder.db, seed);
    },
    async queriesOf(read) {
      const pool = real!.pool;
      const original = pool.query;
      const sent: string[] = [];
      pool.query = function (this: typeof pool, ...args: unknown[]) {
        const [query] = args as [string | { text: string }];
        sent.push(typeof query === 'string' ? query : query.text);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof pool.query;
      try {
        await read();
      } finally {
        pool.query = original;
      }
      return sent;
    },
  };
}

export { TEST_DATABASE_URL };
