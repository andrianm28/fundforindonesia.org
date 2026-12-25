import { and, eq } from 'drizzle-orm';
import type { Adapter, AdapterAccount, AdapterUser } from 'next-auth/adapters';
import type { Database } from '@/db';
import { account, user as userTable } from '@/db/schema';
import { insertWithContact, updateWithContact, whereLookup } from '@/db/contact-writes';
import { lookupUserEmail, readUserEmail } from './contact-fields';

/**
 * The Auth.js adapter, over Drizzle (drizzle-migration 02).
 *
 * `@auth/drizzle-adapter` expects a `users` table with a plaintext `email`
 * column, which this schema no longer has (ADR 0012, prd-compliance 16), so
 * this is a small adapter of our own rather than a rewired third-party one.
 * It implements what next-auth calls with `session.strategy: "jwt"` and an
 * OAuth provider (Google): the user and account methods. There is no Session
 * or VerificationToken table, so the database-session and email-link methods
 * are absent, as they were in effect before (PrismaAdapter's versions named
 * models that do not exist).
 *
 * The contract the Prisma version established stays:
 *
 * - **Find by the lookup HMAC, never by the address.** `lookupUserEmail` is the
 *   filter src/app/api/auth/register uses for its duplicate check, so a Donor
 *   can register with an address and then sign in with it through Google, and
 *   the case-insensitive match the HMAC gives is the match the account was
 *   created under.
 * - **Hand next-auth an address it can put on the token.** Every
 *   user-returning method decrypts the one field next-auth reads
 *   (core/routes/callback.js builds the token from `user.email`); a session
 *   without it is silently anonymous.
 * - **`image` is the row's `avatar`.** next-auth's name in, ours stored, and
 *   only next-auth's handed back (ticket 47). `emailVerified` is not stored:
 *   the self-claimed verification is retired (retire-role-hierarchy).
 * - **Writes seal.** `createUser` and `updateUser` go through
 *   src/db/contact-writes.ts, the one place a User write may happen.
 */

type UserRow = typeof userTable.$inferSelect;

/**
 * The row as next-auth wants it. `known` is the address `createUser` was just
 * handed, used so a session can never be anonymous because a read went wrong.
 * A row that cannot be decrypted raises in `readUserEmail` rather than coming
 * back as a half-account.
 */
function toAdapterUser(row: UserRow, known?: string): AdapterUser {
  return {
    id: row.id,
    name: row.name,
    email: known ?? readUserEmail(row) ?? '',
    image: row.avatar ?? null,
    emailVerified: null,
  };
}

export function buildAuthAdapter(db: Database): Adapter {
  async function userById(id: string): Promise<UserRow | undefined> {
    const [row] = await db.select().from(userTable).where(eq(userTable.id, id)).limit(1);
    return row;
  }

  return {
    async createUser(data: Omit<AdapterUser, 'id'>) {
      const row = await insertWithContact(db, 'user', {
        name: data.name ?? '',
        email: data.email,
        avatar: data.image ?? null,
      });
      return toAdapterUser(row, data.email);
    },

    async getUser(id) {
      const row = await userById(id);
      return row ? toAdapterUser(row) : null;
    },

    async getUserByEmail(email) {
      const [row] = await db.select().from(userTable).where(whereLookup('user', lookupUserEmail(email))).limit(1);
      return row ? toAdapterUser(row) : null;
    },

    async getUserByAccount({ provider, providerAccountId }) {
      const [found] = await db
        .select({ user: userTable })
        .from(account)
        .innerJoin(userTable, eq(account.userId, userTable.id))
        .where(and(eq(account.provider, provider), eq(account.providerAccountId, providerAccountId)))
        .limit(1);
      return found ? toAdapterUser(found.user) : null;
    },

    async updateUser({ id, name, email, image }) {
      // Only what a User row has, under its own names; `emailVerified` is dropped.
      const values = {
        ...(name !== undefined && name !== null ? { name } : {}),
        ...(email !== undefined ? { email } : {}),
        ...(image !== undefined ? { avatar: image } : {}),
      };
      if (Object.keys(values).length === 0) {
        const row = await userById(id);
        if (!row) throw new Error(`updateUser: no user ${id}`);
        return toAdapterUser(row);
      }
      const [row] = await updateWithContact(db, 'user', eq(userTable.id, id), values);
      if (!row) throw new Error(`updateUser: no user ${id}`);
      return toAdapterUser(row);
    },

    async deleteUser(id) {
      await db.delete(userTable).where(eq(userTable.id, id));
    },

    async linkAccount(data: AdapterAccount) {
      await db.insert(account).values({
        userId: data.userId,
        type: data.type,
        provider: data.provider,
        providerAccountId: data.providerAccountId,
        refreshToken: data.refresh_token ?? null,
        accessToken: data.access_token ?? null,
        expiresAt: data.expires_at ?? null,
        tokenType: data.token_type ?? null,
        scope: data.scope ?? null,
        idToken: data.id_token ?? null,
        sessionState: typeof data.session_state === 'string' ? data.session_state : null,
      });
    },

    async unlinkAccount({ provider, providerAccountId }: Pick<AdapterAccount, 'provider' | 'providerAccountId'>) {
      await db
        .delete(account)
        .where(and(eq(account.provider, provider), eq(account.providerAccountId, providerAccountId)));
    },
  };
}
