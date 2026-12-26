import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A hidden or deleted Prayer never reaches a visitor (PKS pemenuhan 10, Pasal
 * 3.7c). Every application file that reads the Prayer table is listed here
 * with the reason it may, and each PUBLIC reader must go through the one rule
 * in src/lib/prayer-moderation.ts (`publicPrayerCondition` for a Drizzle query,
 * `publicPrayerWhere` for a Prisma one). A new reader is a reviewer's call, made
 * visibly in this diff.
 */
const PUBLIC_READERS: Record<string, RegExp> = {
  // The Campaign page's Prayer list and the platform-wide feed.
  'src/app/api/prayers/route.ts': /\bpublicPrayerCondition\(/,
  // The Prayer Wall and "Sorotan doa" on the home page, and the Admin's marks
  // behind the latter (PKS pemenuhan 15). Each reader is pinned below.
  'src/lib/home-curation.ts': /\bpublicPrayerCondition\(/,
  // Aamiin on a Prayer a visitor can no longer see is refused as not found.
  'src/app/api/prayers/[id]/amiin/route.ts': /\bpublicPrayerCondition\(/,
  // The Admin's curation screen offers only Prayers a visitor can see today as
  // candidates for "Sorotan doa" (PKS pemenuhan 15).
  'src/app/admin/kurasi/page.tsx': /\.where\(publicPrayerCondition\(\)\)/,
};

const NON_PUBLIC_READERS = [
  // Moderators see hidden Prayers by design; the module owns who and how.
  'src/lib/prayer-moderation.ts',
  // Writes the Prayer with the Donation, and reads nothing back to a visitor.
  'src/app/api/donations/route.ts',
  // Removes the Donor's link from their own Prayer; shows nothing.
  'src/lib/donor-anonymisation.ts',
];

/**
 * Through Prisma: the model of any client. Through Drizzle: the `prayer` table
 * object imported from the schema under any name, a relational query on it, or
 * the table named in raw SQL. Importing the table is what counts, so a file
 * cannot read it by a spelling this does not know.
 */
const READS_PRAYERS = [
  /\bprisma\.prayer\b|\btx\.prayer\b|\bdb\.prayer\b/,
  /import\s*\{[^}]*\bprayer\b[^}]*\}\s*from\s*['"][^'"]*\/schema['"]/,
  /import\s*\*\s*as\s+\w+\s+from\s*['"][^'"]*\/schema['"]/,
  /\bschema\.prayer\b|\bquery\.prayer\b/,
  /"Prayer"/,
  // Prayers reached through another table's relation.
  /\bwith\s*:\s*\{[\s\S]{0,400}?\bprayers?\s*:/,
];

/** The schema itself and the client built from all of it. */
const SCHEMA_FILES = ['src/db/index.ts', 'src/db/relations.ts', 'src/db/schema.ts'];

const readsPrayers = (source: string) => READS_PRAYERS.some((pattern) => pattern.test(source));

function applicationFiles(dir = 'src'): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return full === join('src', 'generated') ? [] : applicationFiles(full);
    return /\.tsx?$/.test(full) && !/\.test\.tsx?$/.test(full) ? [full] : [];
  });
}

describe('every reader of the Prayer table is accounted for', () => {
  it('no other application file touches it', () => {
    const readers = applicationFiles().filter(
      (file) => !SCHEMA_FILES.includes(file) && readsPrayers(readFileSync(file, 'utf8')),
    );
    expect(readers.sort()).toEqual([...Object.keys(PUBLIC_READERS), ...NON_PUBLIC_READERS].sort());
  });

  it.each(Object.entries(PUBLIC_READERS))('%s applies the public Prayer rule', (file, rule) => {
    expect(readFileSync(file, 'utf8')).toMatch(rule);
  });
});

describe('the scan recognises a Prayer read however it is written', () => {
  it.each([
    'await prisma.prayer.findMany()',
    "import { campaign, prayer } from '@/db/schema';",
    "import {\n  campaign,\n  prayer as prayerTable,\n} from '@/db/schema';",
    "import * as tables from '@/db/schema';",
    'db.select().from(schema.prayer)',
    'db.query.prayer.findMany()',
    'db.query.campaign.findMany({ with: { creator: true, prayers: true } })',
    'sql`SELECT * FROM "Prayer"`',
  ])('%s', (source) => {
    expect(readsPrayers(source)).toBe(true);
  });

  it('and not a table whose name only begins with it', () => {
    expect(readsPrayers("import { prayerHighlight } from '@/db/schema';")).toBe(false);
  });
});

describe('the home page shows only Prayers that pass the public rule', () => {
  it.each(['loadRecentPrayers', 'loadHighlightedPrayers'])('%s filters on it', (name) => {
    const source = readFileSync('src/lib/home-curation.ts', 'utf8');
    const reader = source.slice(source.indexOf(`export async function ${name}`)).split('\n}\n')[0];
    expect(reader).toMatch(/\.where\(and\(publicPrayerCondition\(\), prayerCampaign\)\)/);
  });

  // listCuration is the Admin's own list of marks: it shows hidden Prayers by
  // design, and only the ADMIN route and page call it. setPrayerHighlights
  // only checks that the ids it was sent exist.
  it('no other public reader hides in that module', () => {
    const source = readFileSync('src/lib/home-curation.ts', 'utf8');
    const readers = source
      .split(/\nexport async function /)
      .slice(1)
      .filter((body) => /\b(?:from|\w*[jJ]oin)\(prayer\b|\bprayer:\s*\{/.test(body))
      .map((body) => /^\w+/.exec(body)![0]);
    expect(readers.sort()).toEqual([
      'listCuration',
      'loadHighlightedPrayers',
      'loadRecentPrayers',
      'setPrayerHighlights',
    ]);
  });

  it('only Admin files call listCuration', () => {
    const callers = applicationFiles().filter(
      (file) => file !== join('src', 'lib', 'home-curation.ts') && /\blistCuration\b/.test(readFileSync(file, 'utf8')),
    );
    expect(callers.sort()).toEqual(['src/app/admin/kurasi/page.tsx', 'src/app/api/admin/kurasi/route.ts']);
  });

  it('the page reads Prayers through those two alone', () => {
    const source = readFileSync('src/app/page.tsx', 'utf8');
    expect(source).toMatch(/\bloadRecentPrayers\(/);
    expect(source).toMatch(/\bloadHighlightedPrayers\(/);
    expect(readsPrayers(source)).toBe(false);
  });
});
