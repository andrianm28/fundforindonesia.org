// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { campaign, category, escrowHoldSetting, platformFeeRule, platformFeeThreshold, user } from '@/db/schema';
import { sealUserEmail } from '@/lib/contact-fields';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../../../tests/support/real-drizzle-db';

/**
 * The Platform Fee and Escrow Hold settings on a real Postgres: what a POST
 * stores and answers, which row is in force, and what the Admin screens show.
 */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { world: null as unknown, prisma: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
  session: { user: { id: 'admin', assignments: ['ADMIN'] as string[] } },
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/prisma', () => ({ prisma: delegate(() => holder.prisma as object) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { POST as postFee } from './route';
import { POST as postHold } from '../escrow-hold/route';
import FeePage from '../../../admin/platform-fee/page';
import HoldPage from '../../../admin/escrow-hold/page';

const request = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, { method: 'POST', body: JSON.stringify(body) });
const fee = (body: unknown) => postFee(request('/api/admin/platform-fee', body));
const hold = (body: unknown) => postHold(request('/api/admin/escrow-hold', body));
const at = (day: number) => new Date(Date.UTC(2026, 0, day, 3, 0));
const CUID = /^c[a-z0-9]{24}$/;

/** The visible text of one labelled section, a row per line. */
function section(html: string, id: string): string[] {
  const body = html.split(`aria-labelledby="${id}"`)[1]!.split('</section>')[0]!;
  return body
    .split('</tr>')
    .map((row) => row.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/^[^|]*>\|?|\|$/g, '').trim())
    .filter(Boolean);
}

describe.skipIf(!TEST_DATABASE_URL)('fee and hold settings -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[fee settings] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('fee_settings');
    holder.world = world;
    const { PrismaClient: Client } = await import('@/generated/prisma/client');
    holder.prisma = new Client({ adapter: new PrismaPg({ connectionString: world.pool.options.connectionString }) });
    const { db } = world;
    await db.insert(user).values(
      [['admin', 'Ana'], ['owner', 'Budi']].map(([id, name]) => ({
        id: id!, name: name!, ...sealUserEmail(`${id}@example.test`),
      })),
    );
    await db.insert(category).values({ slug: 'bencana', name: 'Bencana Alam', icon: 'x' });
    await db.insert(campaign).values(
      [['sumur', 'Sumur Desa'], ['atap', 'Atap Sekolah']].map(([id, title]) => ({
        id: id!, slug: id!, title: title!, description: 'd', story: 's', coverImage: '/uploads/a.jpg',
        targetAmount: 1_000_000, category: 'bencana', creatorId: 'owner', lifecycleStatus: 'ACTIVE' as const,
      })),
    );
  }, 120_000);

  afterAll(async () => {
    await (holder.prisma as PrismaClient | null)?.$disconnect();
    await world?.drop();
  }, 60_000);

  it('says nothing is set on empty tables', async () => {
    const feeHtml = renderToStaticMarkup(await FeePage());
    expect(section(feeHtml, 'fee-current')).toMatchInlineSnapshot(`
      [
        "Aturan yang berlaku|Berlaku untuk|Nilai|Terakhir diubah",
        "|donation|Belum diatur|-",
        "|wakaf|Belum diatur|-",
        "|hibah|Belum diatur|-",
        "|Ambang pembebasan|Belum diatur|-",
        "|Urutan yang dipakai untuk satu Campaign: override Campaign, lalu Category, lalu Kind. Tanpa aturan sama sekali, fee-nya 0.",
      ]
    `);
    expect(feeHtml).toContain('Belum ada perubahan.');
    const holdHtml = renderToStaticMarkup(await HoldPage());
    expect(section(holdHtml, 'hold-current')).toMatchInlineSnapshot(`
      [
        "Lama yang berlaku|Berlaku untuk|Lama|Terakhir diubah",
        "|Default (semua Category dan Trip Fee)|7 hari (bawaan, belum diatur)|-",
        "|Urutan yang dipakai untuk satu Campaign: override Category, lalu default. Batas 1 sampai 30 hari.",
      ]
    `);
    expect(holdHtml).toContain('Belum ada perubahan.');
  });

  it.each([
    [{ scope: 'KIND', kind: 'DONATION', percentBps: 250, category: 'x', campaignId: 'sumur' }, { kind: 'DONATION', category: null, campaignId: null }],
    [{ scope: 'CATEGORY', category: 'bencana', percentBps: 300, kind: 'WAKAF' }, { kind: null, category: 'bencana', campaignId: null }],
    [{ scope: 'CAMPAIGN', campaignId: 'sumur', percentBps: 0, category: 'x' }, { kind: null, category: null, campaignId: 'sumur' }],
  ])('stores and answers one %o rule', async (body, keys) => {
    const before = Date.now();
    const response = await fee({ target: 'rule', ...body });
    expect(response.status).toBe(201);
    const { rule } = await response.json();
    expect(Object.keys(rule)).toEqual(['id', 'scope', 'kind', 'category', 'campaignId', 'percentBps', 'setById', 'setAt']);
    expect(rule).toEqual({
      id: expect.stringMatching(CUID), scope: body.scope, ...keys, percentBps: body.percentBps,
      setById: 'admin', setAt: expect.any(String),
    });
    expect(Date.parse(rule.setAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(rule.setAt)).toBeLessThanOrEqual(Date.now());
    const stored = (await world.db.select().from(platformFeeRule)).find((row) => row.id === rule.id);
    expect(stored).toEqual({ ...rule, setAt: new Date(rule.setAt) });
  });

  it('stores and answers a threshold', async () => {
    const before = Date.now();
    const response = await fee({ target: 'threshold', amount: 0 });
    expect(response.status).toBe(201);
    const { threshold } = await response.json();
    expect(Object.keys(threshold)).toEqual(['id', 'amount', 'setById', 'setAt']);
    expect(threshold).toEqual({ id: expect.stringMatching(CUID), amount: 0, setById: 'admin', setAt: expect.any(String) });
    expect(Date.parse(threshold.setAt)).toBeGreaterThanOrEqual(before);
    expect(await world.db.select().from(platformFeeThreshold)).toEqual([{ ...threshold, setAt: new Date(threshold.setAt) }]);
  });

  it.each([
    [{ scope: 'DEFAULT', days: 10, category: 'bencana' }, null],
    [{ scope: 'CATEGORY', category: ' bencana ', days: 3 }, 'bencana'],
  ])('stores and answers one %o hold', async (body, stored) => {
    const before = Date.now();
    const response = await hold(body);
    expect(response.status).toBe(201);
    const { setting } = await response.json();
    expect(Object.keys(setting)).toEqual(['id', 'scope', 'category', 'days', 'setById', 'setAt']);
    expect(setting).toEqual({
      id: expect.stringMatching(CUID), scope: body.scope, category: stored, days: body.days,
      setById: 'admin', setAt: expect.any(String),
    });
    expect(Date.parse(setting.setAt)).toBeGreaterThanOrEqual(before);
    const row = (await world.db.select().from(escrowHoldSetting)).find((r) => r.id === setting.id);
    expect(row).toEqual({ ...setting, setAt: new Date(setting.setAt) });
  });

  // A value of the wrong type is a server error and writes nothing, never a
  // row holding whatever the driver would make of it.
  it.each([
    { scope: 'CATEGORY', category: 5, percentBps: 10 },
    { scope: 'CATEGORY', category: { a: 1 }, percentBps: 10 },
    { scope: 'CATEGORY', category: ['bencana'], percentBps: 10 },
    { scope: 'CAMPAIGN', campaignId: ['sumur'], percentBps: 10 },
    { scope: 'KIND', kind: 'NOPE', percentBps: 10 },
    { scope: 'NOPE', percentBps: 10 },
    { scope: 'CAMPAIGN', campaignId: 'no-such', percentBps: 10 },
  ])('answers 500 to %o and writes nothing', async (body) => {
    const before = (await world.db.select().from(platformFeeRule)).length;
    expect((await fee({ target: 'rule', ...body })).status).toBe(500);
    expect((await world.db.select().from(platformFeeRule)).length).toBe(before);
  });

  it('keeps every earlier row: the tables are the history', async () => {
    await fee({ target: 'rule', scope: 'KIND', kind: 'DONATION', percentBps: 400 });
    const rows = await world.db.select().from(platformFeeRule).orderBy(asc(platformFeeRule.setAt));
    expect(rows.map((r) => r.percentBps)).toEqual([250, 300, 0, 400]);
  });

  it('shows the newest row per key on each screen, and all rows newest first', async () => {
    const { db } = world;
    await db.delete(platformFeeRule);
    await db.delete(platformFeeThreshold);
    await db.delete(escrowHoldSetting);
    const rule = (id: string, day: number, percentBps: number, over: Partial<typeof platformFeeRule.$inferInsert>) => ({
      id, scope: 'KIND' as const, percentBps, setById: 'admin', setAt: at(day), ...over,
    });
    await db.insert(platformFeeRule).values([
      rule('k-new', 5, 250, { kind: 'DONATION' }),
      rule('k-old', 1, 700, { kind: 'DONATION' }),
      rule('cat', 2, 300, { scope: 'CATEGORY', category: 'bencana' }),
      rule('camp-old', 3, 900, { scope: 'CAMPAIGN', campaignId: 'sumur' }),
      rule('camp-new', 4, 100, { scope: 'CAMPAIGN', campaignId: 'sumur', setById: 'owner' }),
    ]);
    await db.insert(platformFeeThreshold).values([
      { id: 't-old', amount: 40_000, setById: 'owner', setAt: at(6) },
      { id: 't-new', amount: 75_000, setById: 'admin', setAt: at(7) },
    ]);
    await db.insert(escrowHoldSetting).values([
      { id: 'h-old', scope: 'DEFAULT', days: 14, setById: 'admin', setAt: at(1) },
      { id: 'h-new', scope: 'DEFAULT', days: 10, setById: 'owner', setAt: at(3) },
      { id: 'h-cat', scope: 'CATEGORY', category: 'bencana', days: 3, setById: 'admin', setAt: at(2) },
    ]);
    const feeHtml = renderToStaticMarkup(await FeePage());
    expect(section(feeHtml, 'fee-current')).toMatchInlineSnapshot(`
      [
        "Aturan yang berlaku|Berlaku untuk|Nilai|Terakhir diubah",
        "|donation|2,5%|Ana, 5 Januari 2026 pukul 10.00 WIB",
        "|wakaf|Belum diatur|-",
        "|hibah|Belum diatur|-",
        "|Category: |bencana|3%|Ana, 2 Januari 2026 pukul 10.00 WIB",
        "|Campaign: |Sumur Desa|1%|Budi, 4 Januari 2026 pukul 10.00 WIB",
        "|Ambang pembebasan|Rp75.000|Ana, 7 Januari 2026 pukul 10.00 WIB",
        "|Urutan yang dipakai untuk satu Campaign: override Campaign, lalu Category, lalu Kind. Tanpa aturan sama sekali, fee-nya 0.",
      ]
    `);
    expect(section(feeHtml, 'fee-history')).toMatchInlineSnapshot(`
      [
        "Riwayat perubahan|Waktu|Yang diubah|Nilai|Oleh",
        "|7 Januari 2026 pukul 10.00 WIB|Ambang pembebasan|Rp75.000|Ana",
        "|6 Januari 2026 pukul 10.00 WIB|Ambang pembebasan|Rp40.000|Budi",
        "|5 Januari 2026 pukul 10.00 WIB|Kind donation|2,5%|Ana",
        "|4 Januari 2026 pukul 10.00 WIB|Campaign Sumur Desa|1%|Budi",
        "|3 Januari 2026 pukul 10.00 WIB|Campaign Sumur Desa|9%|Ana",
        "|2 Januari 2026 pukul 10.00 WIB|Category bencana|3%|Ana",
        "|1 Januari 2026 pukul 10.00 WIB|Kind donation|7%|Ana",
      ]
    `);
    const holdHtml = renderToStaticMarkup(await HoldPage());
    expect(section(holdHtml, 'hold-current')).toMatchInlineSnapshot(`
      [
        "Lama yang berlaku|Berlaku untuk|Lama|Terakhir diubah",
        "|Default (semua Category dan Trip Fee)|10 hari|Budi, 3 Januari 2026 pukul 10.00 WIB",
        "|Category: |bencana|3 hari|Ana, 2 Januari 2026 pukul 10.00 WIB",
        "|Urutan yang dipakai untuk satu Campaign: override Category, lalu default. Batas 1 sampai 30 hari.",
      ]
    `);
    expect(section(holdHtml, 'hold-history')).toMatchInlineSnapshot(`
      [
        "Riwayat perubahan|Waktu|Yang diubah|Lama|Oleh",
        "|3 Januari 2026 pukul 10.00 WIB|Default|10 hari|Budi",
        "|2 Januari 2026 pukul 10.00 WIB|Category bencana|3 hari|Ana",
        "|1 Januari 2026 pukul 10.00 WIB|Default|14 hari|Ana",
      ]
    `);
  });
});
