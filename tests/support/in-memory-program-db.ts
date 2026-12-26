import type { SQL } from 'drizzle-orm';
import type { Sector } from '@/generated/prisma/client';
import { rendered } from './db-double';
import { valueOf } from './ledger-group-by';
import { ledgerEntry } from '@/db/schema';

/**
 * In-memory stand-in for what the Program pages and routes read through `db`:
 * the public catalog, the Admin's edit and the Program's ledger sums. The real
 * route and page modules run
 * against it, and the tests assert on which Programs come back rather than on
 * how the query was built.
 *
 * Lives outside src/ so the static guards that scan src/ never mistake it for
 * application code.
 */

export type ProgramRow = {
  id: string;
  slug: string;
  title: string;
  sector: Sector;
  problem: string;
  beneficiaries: string;
  location: string;
  activities: string;
  budget: number;
  timeline: string;
  kpis: string[];
  documentation: string[];
  impactReport: string | null;
  reportedAmount: number;
  reportedAsOf: Date | null;
  reportedNote: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export function programRow(overrides: Partial<ProgramRow> = {}): ProgramRow {
  return {
    id: 'program-1',
    slug: 'klinik-keliling-pesisir',
    title: 'Klinik Keliling Pesisir',
    sector: 'HEALTH',
    problem: 'Akses layanan kesehatan dasar di pesisir masih jauh.',
    beneficiaries: '1.000 warga pesisir di tiga kecamatan.',
    location: 'Pesisir Utara, Jawa Barat',
    activities: 'Pemeriksaan rutin, rujukan, dan pendampingan.',
    budget: 500_000_000,
    timeline: 'Jan–Des 2027',
    kpis: ['1.000 warga terlayani', 'Rujukan tepat waktu 90%'],
    documentation: ['https://contoh.test/rencana.pdf'],
    impactReport: 'Quarter pertama: 240 pemeriksaan.',
    reportedAmount: 0,
    reportedAsOf: null,
    reportedNote: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/** The Program columns a condition compares, all by plain equality. */
function equalities(condition: SQL | undefined): [string, unknown][] {
  if (!condition) return [];
  const { sql, params } = rendered(condition);
  const known = /^\(*"Program"\."\w+" = \$\d+(?:\)* and \(*"Program"\."\w+" = \$\d+)*\)*$/;
  if (!known.test(sql)) throw new Error(`in-memory Program db cannot answer: ${sql}`);
  return Array.from(sql.matchAll(/"Program"\."(\w+)" = \$(\d+)/g), (match) => [match[1]!, params[Number(match[2]) - 1]]);
}

const matching = (condition: SQL | undefined) => (row: ProgramRow) =>
  equalities(condition).every(([key, value]) => row[key as keyof ProgramRow] === value);

/** Only the columns asked for, or the whole row. */
function shape(row: ProgramRow, columns?: Record<string, unknown>): Record<string, unknown> {
  if (!columns) return { ...row };
  return Object.fromEntries(Object.keys(columns).map((key) => [key, row[key as keyof ProgramRow]]));
}

/** A ledger row as the Program page reads it: only the columns programBalance filters and sums on. */
export type ProgramLedgerRow = {
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: number;
  programId: string | null;
  /** The Manual Contribution that put the entry there; null is money nothing explains. */
  manualContributionId?: string | null;
};

/** One PROGRAM_BALANCE credit, the shape a Manual Contribution to a Program leaves. */
export function programCredit(programId: string, amount: number): ProgramLedgerRow[] {
  return [{ account: 'PROGRAM_BALANCE', direction: 'CREDIT', amount, programId, manualContributionId: 'manual-contribution-1' }];
}

/** A PROGRAM_BALANCE movement no Manual Contribution accounts for: a broken book. */
export function programUnexplainedEntry(
  programId: string,
  amount: number,
  direction: 'DEBIT' | 'CREDIT' = 'CREDIT',
): ProgramLedgerRow[] {
  return [{ account: 'PROGRAM_BALANCE', direction, amount, programId, manualContributionId: null }];
}

export function makeProgramDb(seed: { programs?: ProgramRow[]; ledgerEntries?: ProgramLedgerRow[] } = {}) {
  const ledgerEntries = [...(seed.ledgerEntries ?? [])];
  const rows = (seed.programs ?? []).map((p) => ({ ...p, kpis: [...p.kpis], documentation: [...p.documentation] }));

  const prisma = { program: { count: async () => rows.length } };

  // programBooks (manual-contributions.ts): the PROGRAM_BALANCE entries of the
  // Programs asked for, summed per direction. Its conditions are proven on
  // Postgres, in src/lib/money/read-reports.real-db.test.ts.
  const ledgerSums = (condition: SQL) => {
    const { sql, params } = rendered(condition);
    const explainedOnly = sql.includes('"manualContributionId" is not null');
    const wanted = ledgerEntries.filter(
      (row) =>
        params.includes(row.programId) &&
        params.includes(row.account) &&
        params.includes(valueOf(row, 'sandbox')) &&
        (!explainedOnly || (row.manualContributionId ?? null) !== null),
    );
    return ['CREDIT', 'DEBIT'].map((direction) => ({
      direction,
      total: String(wanted.filter((row) => row.direction === direction).reduce((total, row) => total + row.amount, 0)),
    }));
  };

  // The public readers' side (src/lib/programs.ts reads through `db.query`).
  // Their `where` callback runs against the row itself, with an `eq` that
  // answers in memory. The list always comes back by title: the order asked for
  // is proven on Postgres, in src/lib/programs.public.test.ts.
  type Callback = (row: ProgramRow, operators: { eq: (a: unknown, b: unknown) => boolean }) => boolean;
  const equal = { eq: (a: unknown, b: unknown) => a === b };
  let nextId = rows.length + 1;
  const statements = {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === ledgerEntry) {
          return { where: (where: SQL) => ({ groupBy: async () => ledgerSums(where) }) };
        }
        let condition: SQL | undefined;
        let newestFirst = false;
        const chain = {
          where: (where?: SQL) => ((condition = where), chain),
          orderBy: (order: SQL) => {
            const { sql } = rendered(order);
            if (sql !== '"Program"."createdAt" desc') throw new Error(`in-memory Program db cannot order by: ${sql}`);
            newestFirst = true;
            return chain;
          },
          then: (resolve: (found: unknown[]) => unknown, reject?: (error: unknown) => unknown) => {
            const found = rows.filter(matching(condition));
            if (newestFirst) found.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
            return Promise.resolve(found.map((row) => shape(row, fields))).then(resolve, reject);
          },
        };
        return chain;
      },
    }),
    insert: () => ({
      values: (data: Omit<ProgramRow, 'id'>) => ({
        returning: async () => {
          if (rows.some((row) => row.slug === data.slug)) throw new Error('Unique constraint failed on Program.slug');
          const row = { ...data, id: `program-${nextId++}` };
          rows.push(row);
          return [{ ...row }];
        },
      }),
    }),
    update: () => ({
      set: (data: Partial<ProgramRow>) => ({
        where: (condition: SQL) => ({
          returning: async () => rows.filter(matching(condition)).map((row) => ({ ...Object.assign(row, data) })),
        }),
      }),
    }),
  };
  const db = {
    ...statements,
    query: {
      program: {
        findMany: async ({ where, columns }: { where?: Callback; columns: Record<string, boolean> }) =>
          rows
            .filter((row) => !where || where(row, equal))
            .sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
            .map((row) => shape(row, columns)),
        findFirst: async ({ where, columns }: { where: Callback; columns: Record<string, boolean> }) => {
          const row = rows.find((candidate) => where(candidate, equal));
          return row && shape(row, columns);
        },
      },
    },
  };

  return {
    prisma,
    db,
    get ledgerEntries() {
      return ledgerEntries;
    },
    get programs() {
      return rows;
    },
  };
}
