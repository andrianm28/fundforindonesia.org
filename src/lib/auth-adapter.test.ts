// @vitest-environment node
import { createRequire } from 'node:module';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, it, expect } from 'vitest';
import type { AdapterUser } from 'next-auth/adapters';
import { buildAuthAdapter } from './auth-adapter';
import { readUserEmail, sealUserEmail } from './contact-fields';
import { account, user as userTable } from '@/db/schema';
import type { Database } from '@/db';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../tests/support/real-drizzle-db';

/**
 * The Auth.js adapter over Drizzle (drizzle-migration 02), after the contact
 * plaintext columns are gone (ADR 0012, prd-compliance 16).
 *
 * Nothing here mocks the adapter or the database. The adapter runs against a
 * real Postgres migrated by prisma/migrations, so a query naming a column the
 * table does not have (the dropped `User.email`) fails here for the reason it
 * would fail in production; and the real `next-auth/core/lib/callback-handler.js`
 * -- the function the Google callback route calls -- runs over it, which is the
 * sign-in flow as far as it goes without a browser. The Prisma-era version of
 * this file ran the same scenarios over an in-memory double; they are kept.
 */

type Data = Record<string, unknown>;

/**
 * next-auth's own sign-in step, reached the way the Google callback route
 * reaches it: core/routes/callback.js hands the OAuth profile and the provider
 * account straight in. It is a deep import because next-auth's package
 * `exports` does not name it; the path is resolved from the installed package,
 * so it follows whatever version is here.
 */
type CallbackHandler = (params: {
  sessionToken?: string;
  profile: Data;
  account: Data;
  options: Data;
}) => Promise<{ user: AdapterUser; isNewUser: boolean }>;

const require = createRequire(import.meta.url);
const { default: callbackHandler } = require(
  path.join(path.dirname(require.resolve('next-auth')), 'core', 'lib', 'callback-handler.js'),
) as { default: CallbackHandler };

const GOOGLE_ACCOUNT = {
  provider: 'google',
  type: 'oauth',
  providerAccountId: 'google-1234',
  access_token: 'ya29.token',
  token_type: 'Bearer',
  scope: 'openid email profile',
};
const GOOGLE_PROFILE = {
  id: 'google-1234',
  name: 'Andi Wijaya',
  email: 'andi@email.com',
  image: 'https://example.test/andi.png',
};

/** The token core/routes/callback.js builds out of the signed-in user. */
const DEFAULT_TOKEN = (user: AdapterUser) => ({
  name: user.name,
  email: user.email,
  picture: user.image,
  sub: user.id?.toString(),
});

/** One Google sign-in, through the adapter and next-auth's own sign-in step. */
async function signInWithGoogle(db: Database) {
  return callbackHandler({
    profile: GOOGLE_PROFILE,
    account: GOOGLE_ACCOUNT,
    options: {
      adapter: buildAuthAdapter(db),
      events: {},
      session: { strategy: 'jwt', maxAge: 30 * 24 * 60 * 60 },
      jwt: {
        secret: 'a-test-secret',
        maxAge: 30 * 24 * 60 * 60,
        encode: async (token: Data) => token,
        decode: async (token: Data) => token,
      },
    },
  });
}

/** A Donor account as the backfill leaves it: sealed, with its HMAC filled. */
function sealedUser(id: string, email: string, avatar: string | null = null) {
  return { id, name: 'Andi Wijaya', passwordHash: 'hash', donationBalance: 0, avatar, ...sealUserEmail(email) };
}

describe.skipIf(!TEST_DATABASE_URL)('the Auth.js adapter -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[auth adapter real db] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let real: RealDrizzleDb;
  let db: Database;

  beforeAll(async () => {
    useFieldKeys();
    real = await createRealDrizzleDb('auth_adapter');
    db = real.db;
  }, 120_000);

  afterAll(async () => {
    await real?.drop();
  }, 60_000);

  afterEach(async () => {
    await db.delete(account);
    await db.delete(userTable);
  });

  /** Rows in the seed, written straight to the tables (test setup, not app code). */
  async function seed({ users = [], accounts = [] }: { users?: ReturnType<typeof sealedUser>[]; accounts?: Data[] }) {
    // Direct inserts are setup only: the guard in src/db/contact-writes.test.ts
    // covers src/, not test files. These rows are sealed already.
    if (users.length) await db.insert(userTable).values(users);
    for (const row of accounts) {
      await db.insert(account).values({
        userId: row.userId as string,
        type: row.type as string,
        provider: row.provider as string,
        providerAccountId: row.providerAccountId as string,
      });
    }
  }

  const allUsers = () => db.select().from(userTable);

describe('a Google sign-in by a Donor whose account already exists', () => {
  it('signs them in, with their address on the token', async () => {
    // A Donor who signed in with Google before this release: the User row is
    // sealed, and the Account row is what links the Google identity to it.
    await seed({ users: [sealedUser('u1', 'andi@email.com')], accounts: [{ userId: 'u1', ...GOOGLE_ACCOUNT }] });

    const { user, isNewUser } = await signInWithGoogle(db);

    expect(isNewUser).toBe(false);
    expect(user.id).toBe('u1');
    // What AppShell.tsx and akun/page.tsx render: session.user.email.
    expect(DEFAULT_TOKEN(user).email).toBe('andi@email.com');
  });

  // The step the drop broke. `User.email` is not a column any more, so the
  // adapter's own lookup throws on it -- and the same throw in production is an
  // error on the callback route, before a session exists.
  it('finds the account by its sealed address when the Google identity is not linked yet', async () => {
    await seed({ users: [sealedUser('u1', 'andi@email.com')] });

    const found = await buildAuthAdapter(db).getUserByEmail!('Andi@Email.com');

    expect(found?.id).toBe('u1');
    expect(found?.email).toBe('andi@email.com');
  });

  it('does not open a second account on an address that already has one', async () => {
    // next-auth's own rule, now reachable because the lookup works: an address
    // that already has an account cannot become a Google sign-in by accident.
    // Before this release the same refusal happened, because the lookup worked
    // then; what must not happen is a second row.
    await seed({ users: [sealedUser('u1', 'andi@email.com')] });

    await expect(signInWithGoogle(db)).rejects.toThrow(/already exists with the same e-mail address/);
    expect(await allUsers()).toHaveLength(1);
  });
});

describe('a Google sign-in by an address with no account', () => {
  it('creates the account sealed, and signs the new Donor in with their address', async () => {
    const { user, isNewUser } = await signInWithGoogle(db);
    const users = await allUsers();

    expect(isNewUser).toBe(true);
    expect(DEFAULT_TOKEN(user).email).toBe('andi@email.com');

    // `createUser` is handed a NextAuth-shaped user, and `User` has neither
    // `image` nor `emailVerified`: it has `avatar`, and the self-claimed
    // verification is retired. The write has to be mapped rather than passed
    // through, or it names a column the database does not have.
    expect(users).toHaveLength(1);
    expect(users[0]!.id).toMatch(/^c[0-9a-z]{24}$/);
    expect(users[0]!.name).toBe('Andi Wijaya');
    expect(users[0]!.emailHmac).toBeTruthy();
    expect(users[0]!.emailCiphertext).not.toContain('andi');
    expect(users[0]!.avatar).toBe('https://example.test/andi.png');
    expect(readUserEmail(users[0] as never)).toBe('andi@email.com');
  });

  it('signs the same Donor in again through the linked Google account', async () => {
    const created = await signInWithGoogle(db);

    const again = await signInWithGoogle(db);

    expect(again.isNewUser).toBe(false);
    expect(again.user.id).toBe(created.user.id);
    expect(DEFAULT_TOKEN(again.user).email).toBe('andi@email.com');
  });
});

// Ticket 47. The row stores the picture as `avatar`; next-auth builds the
// token's `picture` (and so the session's `image`) from `user.image`. The
// adapter is the one place that translates, and it returns one field, not two.
describe('the picture on the user the adapter hands next-auth', () => {
  const withAvatar = (avatar: string | null) => sealedUser('u1', 'andi@email.com', avatar);
  const storedUser = async () => (await allUsers())[0]!;

  it('arrives as `image` for an account that signs in through its linked Google identity', async () => {
    await seed({ users: [withAvatar('https://example.test/stored.png')], accounts: [{ userId: 'u1', ...GOOGLE_ACCOUNT }] });

    const { user } = await signInWithGoogle(db);

    expect(DEFAULT_TOKEN(user).picture).toBe('https://example.test/stored.png');
    expect('avatar' in user).toBe(false);
  });

  it('arrives as `image` for a Donor created by the sign-in', async () => {
    const { user } = await signInWithGoogle(db);

    expect(DEFAULT_TOKEN(user).picture).toBe('https://example.test/andi.png');
  });

  it('is null, not a broken value, for an account with no picture', async () => {
    await seed({ users: [withAvatar(null)], accounts: [{ userId: 'u1', ...GOOGLE_ACCOUNT }] });

    const { user } = await signInWithGoogle(db);

    expect(DEFAULT_TOKEN(user).picture).toBeNull();
  });

  it('is mapped on every lookup, and written back as `avatar` by updateUser', async () => {
    await seed({ users: [withAvatar('https://example.test/stored.png')] });
    const adapter = buildAuthAdapter(db);

    expect((await adapter.getUser!('u1'))?.image).toBe('https://example.test/stored.png');
    expect((await adapter.getUserByEmail!('andi@email.com'))?.image).toBe('https://example.test/stored.png');

    const updated = await adapter.updateUser!({ id: 'u1', image: 'https://example.test/new.png' });

    expect((await storedUser()).avatar).toBe('https://example.test/new.png');
    expect(updated.image).toBe('https://example.test/new.png');
    expect('avatar' in updated).toBe(false);
  });

  it('leaves the stored avatar alone when updateUser is not given an image', async () => {
    await seed({ users: [withAvatar('https://example.test/stored.png')] });
    const adapter = buildAuthAdapter(db);

    const updated = await adapter.updateUser!({ id: 'u1', name: 'Andi B' });

    expect((await storedUser()).avatar).toBe('https://example.test/stored.png');
    expect((await storedUser()).name).toBe('Andi B');
    expect(updated.image).toBe('https://example.test/stored.png');
  });

  it('never hands next-auth the password hash or a sealed column', async () => {
    await seed({ users: [withAvatar(null)] });

    const found = await buildAuthAdapter(db).getUser!('u1');

    expect(Object.keys(found!).sort()).toEqual(['email', 'emailVerified', 'id', 'image', 'name']);
  });
});

describe('createUser through the adapter', () => {
  it("maps NextAuth's `image` onto the row's `avatar`, and returns it as `image`", async () => {
    const created = await buildAuthAdapter(db).createUser!({
      name: 'Andi',
      email: 'andi@email.com',
      emailVerified: null,
      image: 'https://lh3.googleusercontent.com/a/new',
    });

    const [row] = await db.select().from(userTable).where(eq(userTable.id, created.id));
    expect(row!.avatar).toBe('https://lh3.googleusercontent.com/a/new');
    expect(created.image).toBe('https://lh3.googleusercontent.com/a/new');
    expect('avatar' in created).toBe(false);
  });

  it('stores a null avatar when the sign-in carries no image', async () => {
    const created = await buildAuthAdapter(db).createUser!({
      name: 'Andi',
      email: 'andi@email.com',
      emailVerified: null,
      image: null,
    });

    const [row] = await db.select().from(userTable).where(eq(userTable.id, created.id));
    expect(row!.avatar).toBeNull();
    expect(created.image).toBeNull();
  });

  it('refuses a second account on the same address, whatever its case', async () => {
    const adapter = buildAuthAdapter(db);
    await adapter.createUser!({ name: 'Andi', email: 'andi@email.com', emailVerified: null, image: null });

    await expect(
      adapter.createUser!({ name: 'Andi', email: 'ANDI@email.com', emailVerified: null, image: null }),
    ).rejects.toThrow();
  });
});

describe('linking and unlinking a Google account', () => {
  it('links the account so the next sign-in finds the user by it, and unlinks it', async () => {
    await seed({ users: [sealedUser('u1', 'andi@email.com')] });
    const adapter = buildAuthAdapter(db);

    await adapter.linkAccount!({ userId: 'u1', ...GOOGLE_ACCOUNT, type: 'oauth' });
    expect((await adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'google-1234' }))?.id).toBe('u1');

    const [stored] = await db.select().from(account);
    expect(stored!.accessToken).toBe('ya29.token');
    expect(stored!.tokenType).toBe('Bearer');

    await adapter.unlinkAccount!({ provider: 'google', providerAccountId: 'google-1234' });
    expect(await adapter.getUserByAccount!({ provider: 'google', providerAccountId: 'google-1234' })).toBeNull();
  });
});
});
