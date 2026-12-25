import { asc, eq, isNull, or, sql } from "drizzle-orm";
import type { Database } from "@/db";
import type { DrizzleReader } from "@/db/reader";
import { verificationChecklistAuditEntry, verificationChecklistItem } from "@/db/schema";
import { KINDS, type CampaignKind } from "./campaign-kind";

/**
 * The Admin-configured verification checklist (verification-request 04, PRD
 * §7.1 "configured from the panel, not code"). Admins add, reword, reorder,
 * mark required or optional, scope items to one Kind or leave them general
 * ("Semua"), and deactivate or reactivate items; nothing is
 * ever deleted. Every change writes a VerificationChecklistAuditEntry with the
 * actor, the time, and the item before and after, in the same transaction.
 *
 * Edits apply only to Verification Requests submitted afterwards:
 * `submitCampaign` copies the active items for the Campaign's Kind (the
 * general items plus its Kind's own) into each request, so an existing
 * request's checklist is its own and nothing here touches it.
 *
 * Callers establish the ADMIN Capacity (the routes do, through
 * withAssignmentCheck); these commands take the acting user's id to audit.
 */

export const MAX_LABEL_LENGTH = 300;

/** One row as this module answers it; a NULL `requestKinds` reads as empty, as Prisma read a list column. */
export type ChecklistItem = Omit<typeof verificationChecklistItem.$inferSelect, "requestKinds"> & {
  requestKinds: NonNullable<(typeof verificationChecklistItem.$inferSelect)["requestKinds"]>;
};

function toItem(row: typeof verificationChecklistItem.$inferSelect): ChecklistItem {
  return { ...row, requestKinds: row.requestKinds ?? [] };
}

/** Every item matching `where`, in checklist order. */
async function itemsInOrder(db: DrizzleReader, where?: ReturnType<typeof or>): Promise<ChecklistItem[]> {
  const rows = await db.select().from(verificationChecklistItem).where(where).orderBy(asc(verificationChecklistItem.position));
  return rows.map(toItem);
}

/** Updates one item and returns it; no row is an error, as Prisma's update made it. */
async function updateItem(tx: Tx, itemId: string, data: Partial<ItemState>): Promise<ChecklistItem> {
  const [row] = await tx
    .update(verificationChecklistItem)
    .set(data)
    .where(eq(verificationChecklistItem.id, itemId))
    .returning();
  if (!row) throw new ChecklistItemNotFoundError();
  return toItem(row);
}

/** The audited shape of an item: everything but its id. */
type ItemState = Pick<typeof verificationChecklistItem.$inferSelect, "label" | "required" | "position" | "active" | "kind" | "requiresDocument">;

export class ChecklistItemNotFoundError extends Error {
  constructor() {
    super("Item checklist tidak ditemukan.");
    this.name = "ChecklistItemNotFoundError";
  }
}

export class InvalidChecklistChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidChecklistChangeError";
  }
}

/** The HTTP answer for a refusal from this module, or null for anything else. */
export function checklistErrorToHttp(error: unknown): { status: number; error: string } | null {
  if (error instanceof ChecklistItemNotFoundError) return { status: 404, error: error.message };
  if (error instanceof InvalidChecklistChangeError) return { status: 400, error: error.message };
  return null;
}

/** Every item, active or not, in checklist order: what the editor shows. */
export async function listChecklistItems(
  db: DrizzleReader,
  filter?: { kind?: CampaignKind | null }
): Promise<ChecklistItem[]> {
  // No filter is every item; a Kind is its own items plus the general ones,
  // the same set a submission of that Kind snapshots.
  const { kind } = verificationChecklistItem;
  const where =
    filter?.kind === undefined
      ? undefined
      : filter.kind === null
        ? isNull(kind)
        : or(isNull(kind), eq(kind, filter.kind));
  return itemsInOrder(db, where);
}

function stateOf(item: ItemState): ItemState {
  return {
    label: item.label,
    required: item.required,
    position: item.position,
    active: item.active,
    kind: item.kind,
    requiresDocument: item.requiresDocument,
  };
}

function cleanLabel(label: unknown): string {
  if (typeof label !== "string" || label.trim() === "") {
    throw new InvalidChecklistChangeError("Label item checklist wajib diisi.");
  }
  const trimmed = label.trim();
  if (trimmed.length > MAX_LABEL_LENGTH) {
    throw new InvalidChecklistChangeError(`Label item checklist paling panjang ${MAX_LABEL_LENGTH} karakter.`);
  }
  return trimmed;
}

function cleanFlag(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new InvalidChecklistChangeError(`${name} harus bernilai true atau false.`);
  }
  return value;
}

/**
 * The Kind an item is scoped to, or null for the general ("Semua") items
 * every Kind's submission snapshots. Absent on add is general; on edit
 * absent leaves the scope alone, while an explicit null moves the item back
 * to general.
 */
function cleanKind(value: unknown): CampaignKind | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !(KINDS as readonly string[]).includes(value)) {
    throw new InvalidChecklistChangeError("Kind item checklist tidak dikenal.");
  }
  return value as CampaignKind;
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type AuditAction = (typeof verificationChecklistAuditEntry.$inferInsert)["action"];

async function audit(
  tx: Tx,
  entry: { itemId: string; action: AuditAction; before: ItemState | null; after: ItemState; actorId: string; now: Date }
) {
  await tx.insert(verificationChecklistAuditEntry).values({
    itemId: entry.itemId,
    action: entry.action,
    before: entry.before ?? undefined,
    after: entry.after,
    actedById: entry.actorId,
    actedAt: entry.now,
  });
}

/**
 * Serialises every command that computes positions from the whole list
 * (adding, reordering), so two Admins acting at once never hand out the same
 * position or swap against a stale neighbour. A table lock, not
 * `SELECT ... FOR UPDATE`, which locks nothing on an empty checklist. SHARE
 * ROW EXCLUSIVE conflicts with itself and with writes, but not with plain
 * reads, so `submitCampaign` snapshotting the checklist never waits on it.
 */
async function lockChecklist(tx: Tx) {
  await tx.execute(sql`LOCK TABLE "VerificationChecklistItem" IN SHARE ROW EXCLUSIVE MODE`);
}

/** Adds an item, active, after the last one. `kind` scopes it to one Kind; absent is general. */
export async function addChecklistItem(
  db: Database,
  params: { actorId: string; label: unknown; required: unknown; kind?: unknown; requiresDocument?: unknown; now?: Date }
): Promise<ChecklistItem> {
  const label = cleanLabel(params.label);
  const required = cleanFlag(params.required, "Wajib");
  const kind = cleanKind(params.kind);
  // Absent is a check rather than a paper, as every item was before ticket 64.
  const requiresDocument =
    params.requiresDocument === undefined ? false : cleanFlag(params.requiresDocument, "Butuh dokumen");
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    await lockChecklist(tx);
    const items = await itemsInOrder(tx);
    const position = items.length === 0 ? 1 : items[items.length - 1].position + 1;
    const [created] = await tx
      .insert(verificationChecklistItem)
      .values({ label, required, position, active: true, kind, requiresDocument })
      .returning();
    const item = toItem(created!);
    await audit(tx, { itemId: item.id, action: "CREATED", before: null, after: stateOf(item), actorId: params.actorId, now });
    return item;
  });
}

/**
 * Rewords an item, marks it required or optional, scopes it to one Kind or
 * back to general, says whether it needs an uploaded document (ticket 64), or
 * deactivates or reactivates it: any of `label`, `required`, `kind`,
 * `requiresDocument` and `active`, at least one. A change that leaves the
 * item as it was writes no audit entry.
 */
export async function editChecklistItem(
  db: Database,
  params: {
    actorId: string;
    itemId: string;
    changes: { label?: unknown; required?: unknown; kind?: unknown; active?: unknown; requiresDocument?: unknown };
    now?: Date;
  }
): Promise<ChecklistItem> {
  const { changes } = params;
  const data: Partial<ItemState> = {};
  if (changes.label !== undefined) data.label = cleanLabel(changes.label);
  if (changes.required !== undefined) data.required = cleanFlag(changes.required, "Wajib");
  if (changes.kind !== undefined) data.kind = cleanKind(changes.kind);
  if (changes.active !== undefined) data.active = cleanFlag(changes.active, "Aktif");
  if (changes.requiresDocument !== undefined) {
    data.requiresDocument = cleanFlag(changes.requiresDocument, "Butuh dokumen");
  }
  if (Object.keys(data).length === 0) {
    throw new InvalidChecklistChangeError("Tidak ada perubahan untuk item checklist.");
  }
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    // Lock the row so `before` is the state this change actually replaces.
    await tx.execute(sql`SELECT id FROM "VerificationChecklistItem" WHERE id = ${params.itemId} FOR UPDATE`);
    const [current] = await itemsInOrder(tx, eq(verificationChecklistItem.id, params.itemId));
    if (!current) throw new ChecklistItemNotFoundError();

    const before = stateOf(current);
    const after = { ...before, ...data };
    if (sameState(before, after)) return current;

    const item = await updateItem(tx, current.id, data);
    await audit(tx, { itemId: item.id, action: "UPDATED", before, after: stateOf(item), actorId: params.actorId, now });
    return item;
  });
}

export type MoveDirection = "up" | "down";

/**
 * Swaps an item's position with its neighbour's, active or not, since the
 * editor lists inactive items in place. Moving the first item up or the last
 * down changes nothing and writes no audit entry. Each item whose position
 * changes gets its own audit entry.
 */
export async function moveChecklistItem(
  db: Database,
  params: { actorId: string; itemId: string; direction: unknown; now?: Date }
): Promise<ChecklistItem[]> {
  const { direction } = params;
  if (direction !== "up" && direction !== "down") {
    throw new InvalidChecklistChangeError("Arah pindah harus up atau down.");
  }
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    await lockChecklist(tx);
    const items = await itemsInOrder(tx);
    const index = items.findIndex((item) => item.id === params.itemId);
    if (index === -1) throw new ChecklistItemNotFoundError();
    const neighbourIndex = direction === "up" ? index - 1 : index + 1;
    const neighbour = items[neighbourIndex];
    if (!neighbour) return items;

    const moving = items[index];
    const moved: ChecklistItem[] = [];
    for (const [item, position] of [[moving, neighbour.position], [neighbour, moving.position]] as const) {
      const updated = await updateItem(tx, item.id, { position });
      await audit(tx, { itemId: item.id, action: "UPDATED", before: stateOf(item), after: stateOf(updated), actorId: params.actorId, now });
      moved.push(updated);
    }
    return items.map((item) => moved.find((m) => m.id === item.id) ?? item).sort((a, b) => a.position - b.position);
  });
}

function sameState(a: ItemState, b: ItemState): boolean {
  return (
    a.label === b.label &&
    a.required === b.required &&
    a.position === b.position &&
    a.active === b.active &&
    a.kind === b.kind &&
    a.requiresDocument === b.requiresDocument
  );
}
