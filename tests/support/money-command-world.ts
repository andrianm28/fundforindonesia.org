import { PrismaPg } from '@prisma/adapter-pg';
import type { Database } from '@/db';
import { category, user } from '@/db/schema';
import { PrismaClient } from '@/generated/prisma/client';
import { sealUserEmail } from '@/lib/contact-fields';
import { endPool } from './end-pool';
import { appDrizzleOver, createRealDrizzleDb, useFieldKeys as setFieldKeys } from './real-drizzle-db';

/**
 * A real Postgres for the money commands of drizzle-migration 07: the client
 * `@/db` is in the application (lock timeout included), the Prisma client the
 * not yet migrated code uses, and the rows read back with plain SQL, so a test
 * that states them as literals judges either client.
 */
export async function createMoneyWorld(prefix: string) {
  setFieldKeys();
  const real = await createRealDrizzleDb(prefix);
  const url = real.pool.options.connectionString!;
  const app = appDrizzleOver(url);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

  await app.db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });

  const names = new Map<string, string>();

  return {
    db: app.db as Database,
    pool: app.pool,
    prisma,
    /** Every id in a row that was named here reads as its name. */
    name(id: string, label: string) {
      names.set(id, label);
      return id;
    },
    async users(...ids: string[]) {
      await app.db
        .insert(user)
        .values(ids.map((id) => ({ id, name: `Nama ${id}`, ...sealUserEmail(`${id}@example.test`) })));
    },
    /** `SELECT <columns> FROM <rest>`: ids by name, instants as `<at>`. */
    async rows(statement: string, params: unknown[] = []) {
      const { rows } = await app.pool.query(statement, params);
      return rows.map((row) => readable(row, names));
    },
    readable: (row: unknown) => readable(row as Record<string, unknown>, names),
    async close() {
      await prisma.$disconnect();
      await endPool(app.pool);
      await real.drop();
    },
  };
}

export type MoneyWorld = Awaited<ReturnType<typeof createMoneyWorld>>;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function readable(row: Record<string, unknown>, names: Map<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date || (typeof value === 'string' && ISO_INSTANT.test(value))) {
      out[key] = '<at>';
    } else if (typeof value === 'string') {
      let text = value;
      for (const [id, label] of names) text = text.split(id).join(label);
      out[key] = text;
    } else {
      out[key] = value;
    }
  }
  return out;
}
