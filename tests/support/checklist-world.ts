import { asc, sql } from 'drizzle-orm';
import { user, verificationChecklistAuditEntry, verificationChecklistItem } from '@/db/schema';
import type { ChecklistItemRow } from './in-memory-campaign-db';
import type { RealDrizzleDb } from './real-drizzle-db';
import { sealUserEmail } from '@/lib/contact-fields';

/**
 * The verification checklist on a real Postgres (drizzle-migration 04B): what
 * the tests of the editor and its routes seed and read back.
 */

export async function seedUser(world: RealDrizzleDb, id: string): Promise<void> {
  await world.db
    .insert(user)
    .values({ id, name: id, ...sealUserEmail(`${id}@example.test`) })
    .onConflictDoNothing();
}

/** An empty checklist and audit trail, then exactly `items`; `admin-1` exists to act. */
export async function seedChecklist(world: RealDrizzleDb, items: ChecklistItemRow[] = []): Promise<void> {
  await seedUser(world, 'admin-1');
  await world.db.execute(sql`TRUNCATE "VerificationChecklistItem" CASCADE`);
  if (items.length > 0) await world.db.insert(verificationChecklistItem).values(items);
}

/** Every row, in checklist order. */
export async function checklistItems(world: RealDrizzleDb) {
  return world.db.select().from(verificationChecklistItem).orderBy(asc(verificationChecklistItem.position));
}

/** Every audit row, in the order written (ids from one process sort by creation). */
export async function checklistAudits(world: RealDrizzleDb) {
  return world.db.select().from(verificationChecklistAuditEntry).orderBy(asc(verificationChecklistAuditEntry.id));
}
