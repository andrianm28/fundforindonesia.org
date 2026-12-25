import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { vi } from 'vitest';
import { CampaignStatus } from '@/generated/prisma/client';
import type { SQL } from 'drizzle-orm';
import type { Database } from '@/db';
import { campaign as campaignTable } from '@/db/schema';
import { TEST_DATABASE_URL, setUpPublicWorld, type CampaignSeed } from '../../tests/support/public-world';
import {
  catalogueDemoWhere,
  effectiveStatus,
  listableCampaignWhere,
  showDemoCampaigns,
  sitemapCampaignWhere,
} from './subject-guard';

/**
 * The list filters and the Campaign page's banner must never disagree
 * (CONTEXT.md, Campaign Status). For every stored status and every kind of
 * deadline, Postgres evaluates the condition the readers send against the row,
 * and the answer is compared with `effectiveStatus`.
 */

const NOW = new Date('2026-09-25T12:00:00Z');

const holder = { db: null as unknown as Database };
const world = setUpPublicWorld('guard', holder);
const describeDb = describe.skipIf(!TEST_DATABASE_URL);

function campaignRow(overrides: Partial<CampaignSeed> = {}): CampaignSeed {
  const id = overrides.id ?? 'campaign-1';
  return { slug: id, lifecycleStatus: 'SUBMITTED', deadline: null, isDemo: false, ...overrides, id };
}

/** Leaves only these Campaigns in the database. */
async function onlyCampaigns(...campaigns: CampaignSeed[]): Promise<void> {
  await world.seed({ campaigns });
}

/** The ids of the Campaigns in the database a condition lets through, sorted. */
async function idsMatching(where: SQL | undefined): Promise<string[]> {
  const rows = await holder.db.select({ id: campaignTable.id }).from(campaignTable).where(where);
  return rows.map((r) => r.id).sort();
}

type DeadlineCase = 'no deadline' | 'a past deadline' | 'a deadline of exactly now' | 'a future deadline';

const DEADLINES: Record<DeadlineCase, Date | null> = {
  'no deadline': null,
  'a past deadline': new Date('2026-09-24T12:00:00Z'),
  'a deadline of exactly now': new Date(NOW),
  'a future deadline': new Date('2026-09-26T12:00:00Z'),
};

// Written out rather than derived from effectiveStatus, so the table checks
// the helpers against the glossary, not against the code they mirror.
const LISTABLE: Record<CampaignStatus, Record<DeadlineCase, boolean>> = {
  DRAFT: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  SUBMITTED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  REJECTED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  ACTIVE: { 'no deadline': true, 'a past deadline': false, 'a deadline of exactly now': true, 'a future deadline': true },
  SUSPENDED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  CANCELLED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  COMPLETED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
  EXPIRED: { 'no deadline': false, 'a past deadline': false, 'a deadline of exactly now': false, 'a future deadline': false },
};

const IN_SITEMAP: Record<CampaignStatus, boolean> = {
  DRAFT: false,
  SUBMITTED: false,
  REJECTED: false,
  ACTIVE: true,
  SUSPENDED: false,
  CANCELLED: false,
  COMPLETED: true,
  EXPIRED: true,
};

const cases = Object.values(CampaignStatus).flatMap((status) =>
  (Object.keys(DEADLINES) as DeadlineCase[]).map((label) => ({ status, label, deadline: DEADLINES[label] }))
);

describe('which Campaigns public listings show', () => {
  it('covers every stored status', () => {
    expect(new Set(cases.map((c) => c.status))).toEqual(new Set(Object.keys(LISTABLE)));
  });
});

describeDb('which Campaigns public listings show, asked of Postgres', () => {
  it.each(cases)('a $status Campaign with $label', async ({ status, label, deadline }) => {
    const row = { id: 'campaign-1', lifecycleStatus: status, deadline };
    await onlyCampaigns(campaignRow(row));
    const effective = effectiveStatus(row, NOW);

    const listable = (await idsMatching(await listableCampaignWhere(holder.db, NOW))).length === 1;
    const inSitemap = (await idsMatching(sitemapCampaignWhere())).length === 1;

    expect(listable).toBe(LISTABLE[status][label]);
    expect(listable).toBe(effective === CampaignStatus.ACTIVE);

    expect(inSitemap).toBe(IN_SITEMAP[status]);
    expect(inSitemap).toBe(
      effective === CampaignStatus.ACTIVE ||
        effective === CampaignStatus.EXPIRED ||
        effective === CampaignStatus.COMPLETED
    );
  });
});

/**
 * A Demo Campaign (CONTEXT.md, Demo Campaign) is fixture data, so no public
 * list shows one whatever status it is in: a visitor must not meet one
 * through a listing, a search, or a link a crawler followed. Which rows those
 * are comes from the `isDemo` column alone -- the Campaign's title, slug and
 * id are not evidence of anything, and no list of them is written down
 * anywhere (prd-compliance 26).
 */
const DEMO_ROWS: Array<[string, Partial<CampaignSeed>]> = [
  ['an Active Demo Campaign without a deadline', { isDemo: true }],
  ['an Active Demo Campaign with a future deadline', { isDemo: true, deadline: DEADLINES['a future deadline'] }],
  ['an Active Demo Campaign whose deadline passed', { isDemo: true, deadline: DEADLINES['a past deadline'] }],
  ['a Suspended Demo Campaign', { isDemo: true, lifecycleStatus: CampaignStatus.SUSPENDED }],
  ['an Expired Demo Campaign', { isDemo: true, lifecycleStatus: CampaignStatus.EXPIRED }],
  ['a Completed Demo Campaign', { isDemo: true, lifecycleStatus: CampaignStatus.COMPLETED }],
];

/** Whether a list shows the Campaign `id`, among those now in the database. */
async function lists(id: string, options?: { includeDemo?: boolean }): Promise<boolean> {
  return (await idsMatching(await listableCampaignWhere(holder.db, NOW, options))).includes(id);
}

/** Whether the Prayer Wall may name the Campaign `id`. */
async function catalogueNames(id: string): Promise<boolean> {
  return (await idsMatching(await catalogueDemoWhere(holder.db, NOW))).includes(id);
}

async function sitemapHas(id: string): Promise<boolean> {
  return (await idsMatching(sitemapCampaignWhere())).includes(id);
}

describeDb('which Demo Campaigns public listings show', () => {
  it.each(DEMO_ROWS)('lists no %s, and puts it in no sitemap', async (_label, overrides) => {
    await onlyCampaigns(campaignRow({ id: 'demo', lifecycleStatus: CampaignStatus.ACTIVE, ...overrides }));

    expect(await lists('demo')).toBe(false);
    expect(await sitemapHas('demo')).toBe(false);
  });

  // The rule is the column, not a list of Campaigns: the same row is listed or
  // not depending only on `isDemo`, whatever it is called.
  it.each([
    'Bantu korban bencana (contoh)',
    'Beasiswa Anak Pesisir',
    'demo-campaign',
    'Campaign',
  ])('decides by the isDemo column alone, so "%s" changes nothing', async (title) => {
    await onlyCampaigns(
      campaignRow({ id: 'demo', title, lifecycleStatus: CampaignStatus.ACTIVE, isDemo: true }),
      campaignRow({ id: 'real', title, lifecycleStatus: CampaignStatus.ACTIVE, isDemo: false }),
    );

    expect(await lists('demo')).toBe(false);
    expect(await sitemapHas('demo')).toBe(false);
    expect(await lists('real')).toBe(true);
    expect(await sitemapHas('real')).toBe(true);
  });

  it('still lists one for a privileged screen that asks for them, as an Admin does', async () => {
    await onlyCampaigns(campaignRow({ id: 'demo', lifecycleStatus: CampaignStatus.ACTIVE, isDemo: true }));

    expect(await lists('demo', { includeDemo: true })).toBe(true);
  });
});

const demo = (overrides: Partial<CampaignSeed> = {}) =>
  campaignRow({ id: 'demo', lifecycleStatus: CampaignStatus.ACTIVE, isDemo: true, ...overrides });
const real = (overrides: Partial<CampaignSeed> = {}) =>
  campaignRow({ id: 'real', lifecycleStatus: CampaignStatus.ACTIVE, isDemo: false, ...overrides });

describeDb('SHOW_DEMO_CAMPAIGNS (prd-compliance 56)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, '', 'false', '1', 'yes', 'TRUE', 'true ', 'AUTO', 'Auto', 'auto '])(
    'is off, and the catalogue hides a Demo Campaign, when the value is %j',
    async (value) => {
      vi.stubEnv('SHOW_DEMO_CAMPAIGNS', value as string);
      if (value === undefined) vi.unstubAllEnvs();
      await onlyCampaigns(demo());

      expect(await showDemoCampaigns(holder.db, NOW)).toBe(false);
      expect(await lists('demo')).toBe(false);
      expect(await catalogueNames('demo')).toBe(false);
    }
  );

  it('lists a Demo Campaign, and a real one, when it is exactly "true"', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await onlyCampaigns(demo(), real());

    expect(await showDemoCampaigns(holder.db, NOW)).toBe(true);
    expect(await lists('demo')).toBe(true);
    expect(await lists('real')).toBe(true);
    expect(await catalogueNames('demo')).toBe(true);
  });

  it('still applies the status rule to a Demo Campaign it lists', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await onlyCampaigns(demo({ lifecycleStatus: CampaignStatus.SUSPENDED }));

    expect(await lists('demo')).toBe(false);
  });

  it.each(['true', 'auto'])('never puts a Demo Campaign in the sitemap, even when it is "%s"', async (value) => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', value);
    await onlyCampaigns(demo());

    expect(await sitemapHas('demo')).toBe(false);
  });
});

/**
 * SHOW_DEMO_CAMPAIGNS=auto (rilis-1 ticket 91, owner decision C19): Demo
 * Campaigns are kept while the site has no real Campaign Active, so it is not
 * empty, and leave the public lists on their own from the first real Campaign
 * that is effectively Active.
 */
describeDb('SHOW_DEMO_CAMPAIGNS=auto (rilis-1 91)', () => {
  beforeEach(() => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows Demo Campaigns while no real Campaign is Active', async () => {
    await onlyCampaigns(demo());
    expect(await showDemoCampaigns(holder.db, NOW)).toBe(true);
  });

  it('hides them from the first real Campaign that is Active, with no change to the environment', async () => {
    await onlyCampaigns(demo(), real());
    expect(await showDemoCampaigns(holder.db, NOW)).toBe(false);
  });

  // "Active" is the effective status (CONTEXT.md, Campaign Status): the same
  // table that says which Campaigns a list shows says which one counts here,
  // so a real Campaign past its deadline, or Suspended, does not take the
  // Demo Campaigns away. The ticket's default: they come back when the last
  // real Active Campaign leaves Active, with nothing stored to remember it.
  it.each(cases)('a real $status Campaign with $label', async ({ status, label, deadline }) => {
    await onlyCampaigns(demo(), real({ lifecycleStatus: status, deadline }));

    expect(await showDemoCampaigns(holder.db, NOW)).toBe(!LISTABLE[status][label]);
  });

  it('counts a real Campaign among many, wherever it sits', async () => {
    const others = [
      real({ id: 'draft', lifecycleStatus: CampaignStatus.DRAFT }),
      real({ id: 'completed', lifecycleStatus: CampaignStatus.COMPLETED }),
      demo({ id: 'demo-2' }),
    ];

    await onlyCampaigns(...others, real({ id: 'the-one' }));
    expect(await showDemoCampaigns(holder.db, NOW)).toBe(false);
    await onlyCampaigns(...others);
    expect(await showDemoCampaigns(holder.db, NOW)).toBe(true);
  });

  describe('what the public lists then show', () => {
    it('lists a Demo Campaign, and no real one yet, in the catalogue and the Prayer Wall while nothing real is Active', async () => {
      await onlyCampaigns(demo(), real({ lifecycleStatus: CampaignStatus.SUBMITTED }));

      expect(await lists('demo')).toBe(true);
      expect(await lists('real')).toBe(false);
      expect(await catalogueNames('demo')).toBe(true);
    });

    it('drops every Demo Campaign from both once a real Campaign is Active, and lists the real one', async () => {
      await onlyCampaigns(demo(), real());

      expect(await lists('demo')).toBe(false);
      expect(await catalogueNames('demo')).toBe(false);
      expect(await lists('real')).toBe(true);
      expect(await catalogueNames('real')).toBe(true);
    });

    it.each([
      ['Completed', { lifecycleStatus: CampaignStatus.COMPLETED }],
      ['Suspended', { lifecycleStatus: CampaignStatus.SUSPENDED }],
      ['past its deadline', { deadline: new Date('2026-09-24T12:00:00Z') }],
    ])('brings them back when the last real Active Campaign is %s, with nothing stored to remember it', async (_label, left) => {
      await onlyCampaigns(demo(), real());
      expect(await lists('demo')).toBe(false);
      await onlyCampaigns(demo(), real(left));
      expect(await lists('demo')).toBe(true);
    });

    it('still lists a Demo Campaign for a privileged screen that asks for them, real Campaign or not', async () => {
      await onlyCampaigns(demo(), real());
      expect(await lists('demo', { includeDemo: true })).toBe(true);
    });

    it('still applies the status rule to a Demo Campaign it lists', async () => {
      await onlyCampaigns(demo({ lifecycleStatus: CampaignStatus.SUSPENDED }));
      expect(await lists('demo')).toBe(false);
    });
  });
});

/**
 * The manual override (rilis-1 91, acceptance 3): exactly "true" lists Demo
 * Campaigns beside real ones, for testing on staging, and `off` values list
 * none, whatever the database holds. Neither asks the database anything.
 */
describeDb('SHOW_DEMO_CAMPAIGNS as a manual override (rilis-1 91)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('"true" keeps listing Demo Campaigns even though a real Campaign is Active', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'true');
    await onlyCampaigns(demo(), real());

    expect(await showDemoCampaigns(holder.db, NOW)).toBe(true);
    expect(await lists('demo')).toBe(true);
    expect(await catalogueNames('demo')).toBe(true);
  });

  it.each([undefined, 'false', 'TRUE'])('%j keeps them hidden although no real Campaign is Active', async (value) => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', value as string);
    if (value === undefined) vi.unstubAllEnvs();
    await onlyCampaigns(demo());

    expect(await showDemoCampaigns(holder.db, NOW)).toBe(false);
  });
});

/**
 * What the decision costs (rilis-1 91): at most one bounded read, and only
 * when the switch is `auto` and the caller has not already decided. Never a
 * read per Campaign, never a read for the other values.
 */
describeDb('what deciding whether to show Demo Campaigns reads', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const crowd = Array.from({ length: 40 }, (_, i) => real({ id: `real-${i}` }));

  /** The queries `read` sent to the Campaign table (the zakat switch is read from SiteSetting). */
  const campaignReads = async (read: () => Promise<unknown>) =>
    (await world.queriesOf(read)).filter((text) => text.includes('from "Campaign"'));

  it('is one query that selects only the id and stops at the first, however many Campaigns exist', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');
    await onlyCampaigns(...crowd);

    const reads = await campaignReads(() => listableCampaignWhere(holder.db, NOW));

    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/^select "id" from "Campaign" .* limit \$\d+$/);
  });

  it.each([undefined, 'true', 'false', 'yes'])('is no read at all when the value is %j', async (value) => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', value as string);
    if (value === undefined) vi.unstubAllEnvs();

    const reads = await campaignReads(async () => {
      await listableCampaignWhere(holder.db, NOW);
      await catalogueDemoWhere(holder.db, NOW);
    });

    expect(reads).toEqual([]);
  });

  it('is no read when the caller has already decided, as an Admin screen or a page that decided once does', async () => {
    vi.stubEnv('SHOW_DEMO_CAMPAIGNS', 'auto');

    const reads = await campaignReads(async () => {
      await listableCampaignWhere(holder.db, NOW, { includeDemo: true });
      await catalogueDemoWhere(holder.db, NOW, { includeDemo: false });
    });

    expect(reads).toEqual([]);
  });
});
