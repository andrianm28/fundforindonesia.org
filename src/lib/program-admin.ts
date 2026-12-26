import { desc, eq } from 'drizzle-orm';
import type { Database } from '@/db';
import { program } from '@/db/schema';
import type { Program } from '@/generated/prisma/client';
import {
  cleanCommon,
  InvalidProgramInputError,
  ProgramNotFoundError,
  slugifyTitle,
  type ProgramCreateInput,
  type ProgramUpdateInput,
  type SectorValue,
} from '@/lib/programs';

/**
 * The Admin's reads and writes of whole Program rows. Apart from programs.ts
 * because client components import that module, and this one imports the
 * database schema.
 */

/** Both list columns are nullable in Postgres; an absent list reads as an empty one. */
function toProgram(row: typeof program.$inferSelect): Program {
  return { ...row, kpis: row.kpis ?? [], documentation: row.documentation ?? [] };
}

/** Every Program newest first, or only one Sector's. */
export async function listAdminPrograms(db: Database, sector: SectorValue | null): Promise<Program[]> {
  const rows = await db
    .select()
    .from(program)
    .where(sector === null ? undefined : eq(program.sector, sector))
    .orderBy(desc(program.createdAt));
  return rows.map(toProgram);
}

export async function findProgramById(db: Database, id: string): Promise<Program | null> {
  const [row] = await db.select().from(program).where(eq(program.id, id));
  return row ? toProgram(row) : null;
}

async function idOfSlug(db: Database, slug: string): Promise<string | null> {
  const [row] = await db.select({ id: program.id }).from(program).where(eq(program.slug, slug));
  return row?.id ?? null;
}

async function uniqueSlug(db: Database, base: string, ignoreId: string | null): Promise<string> {
  let candidate = base;
  for (let n = 2; ; n += 1) {
    const taken = await idOfSlug(db, candidate);
    if (taken === null || taken === ignoreId) return candidate;
    candidate = `${base}-${n}`;
  }
}

/** Creates a Program with a slug derived from its title unless one is given. */
export async function createProgram(db: Database, input: ProgramCreateInput): Promise<Program> {
  const cleaned = cleanCommon(input, true);
  // cleanText already refused a missing title on the required path; this guard
  // states the invariant the slug below relies on, rather than casting it away.
  if (cleaned.title === undefined) throw new InvalidProgramInputError('Judul Program wajib diisi.');
  const slug = await uniqueSlug(db, cleaned.slug ?? slugifyTitle(cleaned.title), null);

  const now = new Date();
  const [row] = await db
    .insert(program)
    .values({
      title: cleaned.title,
      slug,
      // The required path: cleanCommon has refused each of these when absent.
      sector: cleaned.sector!,
      problem: cleaned.problem!,
      beneficiaries: cleaned.beneficiaries!,
      location: cleaned.location!,
      activities: cleaned.activities!,
      budget: cleaned.budget!,
      timeline: cleaned.timeline!,
      kpis: cleaned.kpis ?? [],
      documentation: cleaned.documentation ?? [],
      impactReport: cleaned.impactReport,
      reportedAmount: cleaned.reportedAmount ?? 0,
      reportedAsOf: cleaned.reportedAsOf,
      reportedNote: cleaned.reportedNote,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return toProgram(row!);
}

/** Edits a Program: every field optional, but at least one change is required. */
export async function updateProgram(
  db: Database,
  params: { programId: string; changes: ProgramUpdateInput },
): Promise<Program> {
  const current = await findProgramById(db, params.programId);
  if (!current) throw new ProgramNotFoundError();

  const cleaned = cleanCommon(params.changes, false);
  const data: Partial<typeof program.$inferInsert> = {};
  if (cleaned.title !== undefined) data.title = cleaned.title;
  if (cleaned.sector !== null) data.sector = cleaned.sector;
  if (cleaned.problem !== undefined) data.problem = cleaned.problem;
  if (cleaned.beneficiaries !== undefined) data.beneficiaries = cleaned.beneficiaries;
  if (cleaned.location !== undefined) data.location = cleaned.location;
  if (cleaned.activities !== undefined) data.activities = cleaned.activities;
  if (cleaned.budget !== null) data.budget = cleaned.budget;
  if (cleaned.timeline !== undefined) data.timeline = cleaned.timeline;
  if (cleaned.kpis !== null) data.kpis = cleaned.kpis;
  if (cleaned.documentation !== null) data.documentation = cleaned.documentation;
  if (cleaned.impactReport !== undefined) data.impactReport = cleaned.impactReport;
  if (cleaned.reportedAmount !== null) data.reportedAmount = cleaned.reportedAmount;
  if (params.changes.reportedAsOf !== undefined) data.reportedAsOf = cleaned.reportedAsOf;
  if (cleaned.reportedNote !== undefined) data.reportedNote = cleaned.reportedNote;
  if (cleaned.slug !== null && cleaned.slug !== current.slug) {
    const clash = await idOfSlug(db, cleaned.slug);
    if (clash !== null && clash !== current.id) {
      throw new InvalidProgramInputError('Slug Program sudah dipakai Program lain.');
    }
    data.slug = cleaned.slug;
  }
  if (Object.keys(data).length === 0) {
    throw new InvalidProgramInputError('Tidak ada perubahan untuk Program.');
  }

  const [row] = await db
    .update(program)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(program.id, current.id))
    .returning();
  if (!row) throw new Error('No Program to update.');
  return toProgram(row);
}

/** The edit behind a public link: a slug no Program has is the same refusal as an unknown id. */
export async function updateProgramBySlug(db: Database, slug: string, changes: ProgramUpdateInput): Promise<Program> {
  const programId = await idOfSlug(db, slug);
  if (programId === null) throw new ProgramNotFoundError();
  return updateProgram(db, { programId, changes });
}
