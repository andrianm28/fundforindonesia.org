// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import {
  campaign,
  category,
  donation,
  fundraisingPermit,
  kindAuthorisation,
  partnerOrganisation,
  payment,
  prayer,
  program,
  siteSetting,
  user,
} from '@/db/schema';
import type { Database } from '@/db';
import { sealUserEmail } from '@/lib/contact-fields';
import { categoryExists } from '@/lib/categories';
import { updateProgramBySlug } from '@/lib/program-admin';
import { setOperations } from '@/lib/operations-write';
import { createRealDrizzleDb, TEST_DATABASE_URL, useFieldKeys, type RealDrizzleDb } from '../../../tests/support/real-drizzle-db';

/**
 * The Admin's content and settings screens and APIs (Category, Program, Kurasi,
 * Pengaturan Laman Publik, Operasional) on a real Postgres: which rows each
 * statement takes and leaves alone, and what leaves the API.
 */
const { holder, delegate, session } = vi.hoisted(() => ({
  holder: { world: null as unknown },
  delegate: (from: () => object) => new Proxy({}, { get: (_target, key) => Reflect.get(from(), key) }),
  session: { user: { id: 'admin', name: 'Ana', assignments: ['ADMIN'] as string[] } },
}));

vi.mock('@/db', () => ({ db: delegate(() => (holder.world as { db: object }).db) }));
vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn(async () => session) }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import * as categoriesApi from '../api/admin/categories/route';
import * as categoryApi from '../api/admin/categories/[id]/route';
import * as programsApi from '../api/admin/programs/route';
import * as programApi from '../api/admin/programs/[id]/route';
import * as kurasiApi from '../api/admin/kurasi/route';
import * as siteSettingsApi from '../api/admin/site-settings/route';
import * as operationsApi from '../api/admin/operations/route';
import CategoryPage from './kategori/page';
import ProgramsPage from './programs/page';
import EditProgramPage from './programs/[id]/page';
import KurasiPage from './kurasi/page';
import SiteSettingsPage from './site-settings/page';
import OperationsPage from './operasional/page';
import ManagePage from '../akun/kampanye-saya/[slug]/page';

const request = (method: string, body?: unknown, query = '') =>
  new NextRequest(`http://localhost/x${query}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const day = (n: number) => new Date(Date.UTC(2026, 0, n));

describe.skipIf(!TEST_DATABASE_URL)('Admin content and settings -- against real Postgres', () => {
  if (!TEST_DATABASE_URL) {
    console.warn('[admin content] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  let world: RealDrizzleDb;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    useFieldKeys();
    world = await createRealDrizzleDb('admin_content');
    holder.world = world;
    const { db } = world;
    await db.insert(user).values(
      [['admin', 'Ana'], ['admin-2', 'Budi'], ['owner', 'Cici']].map(([id, name]) => ({
        id: id!, name: name!, ...sealUserEmail(`${id}@example.test`),
      })),
    );
  });

  afterAll(async () => {
    await world?.drop();
  });

  const campaignRow = (id: string, over: Record<string, unknown> = {}) => ({
    id, slug: id, title: `Judul ${id}`, description: 'd', story: 's', coverImage: '/uploads/a.jpg', targetAmount: 1_000_000,
    category: 'sekolah', creatorId: 'owner', lifecycleStatus: 'ACTIVE' as const, ...over,
  });

  it('lists, adds, renames and deletes Categories, counting only each one its own Campaigns', async () => {
    const { db } = world;
    await db.insert(category).values([
      { id: 'cat-kosong', slug: 'kosong', name: 'Kosong', icon: 'k', order: 2 },
      { id: 'cat-sekolah', slug: 'sekolah', name: 'Sekolah', icon: 's', order: 1 },
      { id: 'cat-air', slug: 'air', name: 'Air', icon: 'a', order: 2 },
    ]);
    await db.insert(campaign).values([campaignRow('c-1'), campaignRow('c-2'), campaignRow('c-air', { category: 'air' })]);
    const all = (slug: string, name: string, order: number, campaignCount: number) => ({
      id: `cat-${slug}`, slug, name, icon: slug[0], order, campaignCount,
    });
    const listed = [all('sekolah', 'Sekolah', 1, 2), all('air', 'Air', 2, 1), all('kosong', 'Kosong', 2, 0)];

    const list = await categoriesApi.GET(request('GET'));
    expect(await list.json()).toEqual({ categories: listed });
    const html = renderToStaticMarkup(await CategoryPage());
    expect(html.indexOf('Sekolah')).toBeLessThan(html.indexOf('Kosong'));

    expect(await categoryExists(db, 'air')).toBe(true);
    expect(await categoryExists(db, 'cat-air')).toBe(false);

    const bySlug = await categoriesApi.POST(request('POST', { name: 'Lain', slug: 'air', icon: 'x' }));
    expect([bySlug.status, (await bySlug.json()).error]).toEqual([409, 'Slug sudah dipakai kategori lain.']);
    const byName = await categoriesApi.POST(request('POST', { name: 'Air', slug: 'lain', icon: 'x' }));
    expect([byName.status, (await byName.json()).error]).toEqual([409, 'Nama kategori sudah dipakai.']);
    const made = await categoriesApi.POST(request('POST', { name: 'Baru', slug: 'baru', icon: 'b' }));
    expect(made.status).toBe(201);
    const { category: created } = await made.json();
    expect(created).toEqual({ id: expect.stringMatching(/^c/), name: 'Baru', slug: 'baru', icon: 'b', order: 0 });

    expect((await categoryApi.PATCH(request('PATCH', { name: 'Air' }), ctx('cat-kosong'))).status).toBe(409);
    expect((await categoryApi.PATCH(request('PATCH', { name: 'X' }), ctx('tidak-ada'))).status).toBe(404);
    const renamed = await categoryApi.PATCH(request('PATCH', { name: 'Air Bersih' }), ctx('cat-air'));
    expect(await renamed.json()).toEqual({ category: { id: 'cat-air', name: 'Air Bersih', slug: 'air', icon: 'a', order: 2 } });

    const inUse = await categoryApi.DELETE(request('DELETE'), ctx('cat-air'));
    expect((await inUse.json()).error).toBe('Kategori masih dipakai 1 Campaign, jadi tidak bisa dihapus.');
    expect((await categoryApi.DELETE(request('DELETE'), ctx('cat-kosong'))).status).toBe(204);
    expect((await db.select({ name: category.name }).from(category).orderBy(asc(category.name))).map((c) => c.name)).toEqual(
      ['Air Bersih', 'Baru', 'Sekolah'],
    );
  });

  it('names the Category of the Campaign on its manage screen, not another one', async () => {
    await world.db.insert(campaign).values(campaignRow('c-draf', { lifecycleStatus: 'DRAFT', category: 'air' }));
    session.user.id = 'owner';
    const html = renderToStaticMarkup(await ManagePage({ params: Promise.resolve({ slug: 'c-draf' }) }));
    session.user.id = 'admin';
    expect(html).toContain('Air Bersih');
    expect(html).not.toContain('Sekolah');
  });

  it('creates, lists, narrows, reads and edits whole Programs, leaving the others alone', async () => {
    const { db } = world;
    await db.insert(program).values({
      id: 'lama', slug: 'klinik', title: 'Klinik Lama', sector: 'HEALTH', problem: 'm', beneficiaries: 'w', location: 'l',
      activities: 'k', budget: 5, timeline: 't', kpis: null, documentation: null, createdAt: day(1), updatedAt: day(1),
    });

    const made = await programsApi.POST(
      request('POST', {
        title: 'Klinik', sector: 'EDUCATION', problem: 'm2', beneficiaries: 'w2', location: 'l2', activities: 'k2', budget: 7,
        timeline: 't2', kpis: ['satu'],
      }),
    );
    expect(made.status).toBe(201);
    const { program: created } = await made.json();
    expect(created).toEqual({
      id: expect.stringMatching(/^c/), slug: 'klinik-2', title: 'Klinik', sector: 'EDUCATION', problem: 'm2',
      beneficiaries: 'w2', location: 'l2', activities: 'k2', budget: 7, timeline: 't2', kpis: ['satu'], documentation: [],
      impactReport: null, reportedAmount: 0, reportedAsOf: null, reportedNote: null,
      createdAt: expect.any(String), updatedAt: created.createdAt,
    });

    const ids = async (query: string) =>
      ((await (await programsApi.GET(request('GET', undefined, query))).json()).programs as { id: string }[]).map((p) => p.id);
    expect(await ids('')).toEqual([created.id, 'lama']);
    expect(await ids('?sector=health')).toEqual(['lama']);
    const html = renderToStaticMarkup(await ProgramsPage({ searchParams: Promise.resolve({ sector: 'health' }) }));
    expect(html).toContain('Klinik Lama');
    expect(html).not.toContain('klinik-2');

    const old = await (await programApi.GET(request('GET'), ctx('lama'))).json();
    expect(old.program).toMatchObject({ id: 'lama', kpis: [], documentation: [] });
    expect((await programApi.GET(request('GET'), ctx('tidak-ada'))).status).toBe(404);
    expect(renderToStaticMarkup(await EditProgramPage(ctx('lama')))).toContain('Klinik Lama');
    await expect(EditProgramPage(ctx('tidak-ada'))).rejects.toThrow('NEXT_NOT_FOUND');

    const clash = await programApi.PATCH(request('PATCH', { slug: 'klinik' }), ctx(created.id));
    expect((await clash.json()).error).toBe('Slug Program sudah dipakai Program lain.');
    const edited = await programApi.PATCH(
      request('PATCH', { title: 'Klinik Baru', reportedAsOf: '2026-06-30', impactReport: 'jadi' }),
      ctx(created.id),
    );
    const { program: after } = await edited.json();
    expect(after).toEqual({
      ...created, title: 'Klinik Baru', impactReport: 'jadi', reportedAsOf: '2026-06-30T00:00:00.000Z',
      updatedAt: expect.any(String),
    });
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));

    await updateProgramBySlug(db, 'klinik-2', { location: 'pindah' });
    const rows = await db.select().from(program).orderBy(asc(program.createdAt));
    expect(rows.map((r) => [r.id, r.title, r.location, r.updatedAt.getTime() === day(1).getTime()])).toEqual([
      ['lama', 'Klinik Lama', 'l', true],
      [created.id, 'Klinik Baru', 'pindah', false],
    ]);
  });

  it('offers only Active Campaigns and visible Prayers for curation, and saves a slot', async () => {
    const { db } = world;
    await db.insert(campaign).values([
      campaignRow('c-selesai', { lifecycleStatus: 'SUSPENDED' }),
      campaignRow('c-asing', { category: 'tak-terdaftar' }),
    ]);
    const prayers = [['lihat', {}], ['sembunyi', { hidden: true }], ['hapus', { deletedAt: day(2) }]] as const;
    for (const [id, over] of prayers) {
      await db.insert(donation).values({ id: `d-${id}`, campaignId: 'c-1', amount: 1, paymentMethod: 'va', paymentStatus: 'confirmed' });
      await db.insert(payment).values({
        id: `pay-${id}`, donationId: `d-${id}`, provider: 'test', method: 'va', providerRef: `ref-${id}`, amount: 1, status: 'PAID',
      });
      await db.insert(prayer).values({ id, donationId: `d-${id}`, campaignId: 'c-1', text: `Doa ${id}`, ...over });
    }

    const page = renderToStaticMarkup(await KurasiPage());
    expect(page).toContain('Judul c-1 (sekolah)');
    expect(page).not.toContain('Judul c-selesai');
    expect(page).not.toContain('Judul c-draf');
    expect(page).toContain('Doa lihat (Judul c-1)');
    expect(page).not.toContain('Doa sembunyi');
    expect(page).not.toContain('Doa hapus');

    const save = () => kurasiApi.PUT(request('PUT', { slot: 'UNGGULAN_KATEGORI', ids: ['c-asing', 'c-1'] }));
    const both = await Promise.all([save(), save()]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const overview = await (await kurasiApi.GET(request('GET'))).json();
    expect(overview.unggulan.map((c: { id: string; markedByName: string }) => [c.id, c.markedByName])).toEqual([
      ['c-asing', 'Ana'],
      ['c-1', 'Ana'],
    ]);
    expect(renderToStaticMarkup(await KurasiPage())).toContain('Kategori &quot;tak-terdaftar&quot; belum terdaftar');
  });

  it('saves one public-page section and says who last changed each', async () => {
    const { db } = world;
    await db.insert(siteSetting).values({ key: 'contact', value: {}, updatedById: 'admin-2', updatedAt: day(1) });
    for (const about of ['Pertama.', 'Kedua.']) {
      const res = await siteSettingsApi.POST(request('POST', { key: 'footer', value: { about } }));
      expect(res.status).toBe(200);
    }

    const rows = await db.select().from(siteSetting).orderBy(asc(siteSetting.key));
    expect(rows).toEqual([
      { key: 'contact', value: {}, updatedById: 'admin-2', updatedAt: day(1) },
      { key: 'footer', value: { about: 'Kedua.' }, updatedById: 'admin', updatedAt: expect.any(Date) },
    ]);
    expect(rows[1]!.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    const html = renderToStaticMarkup(await SiteSettingsPage());
    expect(html).toContain('Terakhir diubah oleh Budi');
    expect(html).toContain('Terakhir diubah oleh Ana');
  });

  it('saves the switches against the version read, touching only the operations row', async () => {
    const { db } = world;
    expect((await operationsApi.POST(request('POST', { donationsOpen: false }))).status).toBe(200);
    expect((await operationsApi.POST(request('POST', { maintenanceOn: true }))).status).toBe(200);
    const read = await (await operationsApi.GET()).json();
    expect(read.operations).toMatchObject({ donationsOpen: false, maintenance: { on: true, message: '' } });
    expect(read.operations.history).toHaveLength(2);

    // Another row with the very same version: only the key tells them apart.
    const [{ updatedAt }] = await db.select().from(siteSetting).where(eq(siteSetting.key, 'operations'));
    await db.update(siteSetting).set({ updatedAt }).where(eq(siteSetting.key, 'footer'));
    await operationsApi.POST(request('POST', { maintenanceOn: false }));
    const [footer] = await db.select().from(siteSetting).where(eq(siteSetting.key, 'footer'));
    expect(footer!.value).toEqual({ about: 'Kedua.' });

    // A rival save lands between this save's read and its write.
    const rivalled = (rival: () => Promise<unknown>) =>
      ({
        insert: db.insert.bind(db),
        update: db.update.bind(db),
        query: {
          siteSetting: {
            findFirst: async (config: never) => {
              const seen = await db.query.siteSetting.findFirst(config);
              await rival();
              return seen;
            },
          },
        },
        select: db.select.bind(db),
      }) as unknown as Database;
    const save = (donationsOpen: boolean, rival: () => Promise<unknown>) =>
      setOperations(rivalled(rival), { patch: { donationsOpen }, actorId: 'admin', actorName: 'Ana' });
    await expect(
      save(true, () => db.update(siteSetting).set({ updatedAt: day(3) }).where(eq(siteSetting.key, 'operations'))),
    ).rejects.toMatchObject({ name: 'OperationsConflictError' });
    await db.delete(siteSetting).where(eq(siteSetting.key, 'operations'));
    await expect(
      save(false, () => db.insert(siteSetting).values({ key: 'operations', value: {}, updatedById: 'admin-2' })),
    ).rejects.toMatchObject({ name: 'OperationsConflictError' });
    await db.delete(siteSetting).where(eq(siteSetting.key, 'operations'));
  });

  it('accepts as zakat recipient only the named organisation, judged by its own licences', async () => {
    const { db } = world;
    const [from, to] = [new Date(Date.now() - 86_400_000), new Date(Date.now() + 86_400_000)];
    // The licensed one first, so a lookup that ignores the id would find it.
    await db.insert(partnerOrganisation).values([
      { id: 'berizin', name: 'Zulu', fundraiserId: 'owner', registeredById: 'admin' },
      { id: 'tanpa', name: 'Alfa', fundraiserId: 'admin-2', registeredById: 'admin' },
    ]);
    await db.insert(fundraisingPermit).values({
      partnerOrganisationId: 'berizin', number: '1', issuer: 'x', kinds: ['ZAKAT'], validFrom: from, validTo: to, recordedById: 'admin',
    });
    await db.insert(kindAuthorisation).values({
      partnerOrganisationId: 'berizin', kind: 'ZAKAT', documentReference: 'sk-1', validFrom: from, validTo: to, grantedById: 'admin',
    });
    const turnOn = (zakatRecipientOrganisationId: string) =>
      operationsApi.POST(request('POST', { zakatEnabled: true, zakatNisabAmount: 1, zakatRecipientOrganisationId }));

    expect((await (await turnOn('tidak-ada')).json()).error).toBe('Lembaga penerima zakat tidak ditemukan.');
    expect((await turnOn('tanpa')).status).toBe(400);
    expect((await turnOn('berizin')).status).toBe(200);

    const html = renderToStaticMarkup(await OperationsPage());
    expect(html.indexOf('Alfa')).toBeLessThan(html.indexOf('Zulu'));
  });
});
