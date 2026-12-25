// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { Database } from '@/db';
import { setUpPublicWorld, TEST_DATABASE_URL, type CampaignSeed, type WorldSeed } from '../../tests/support/public-world';
import { resolveZakatCheckout, zakatCheckoutRefusal } from './zakat';
import { DEFAULT_OPERATIONS, OPERATIONS_KEY } from './operations';

/** The zakat page's read: the Admin's settings and the Campaign a zakat payment goes to (ADR 0028). */

const NOW = new Date('2026-11-09T03:00:00.000Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const ON = { enabled: true, nisabAmount: 85_000_000, recipientOrganisationId: 'org-1' };

const holder = vi.hoisted(() => ({ db: null as never as Database }));

function campaign(over: CampaignSeed): CampaignSeed {
  return { title: 'Zakat melalui Yayasan Contoh', kind: 'ZAKAT', deadline: day(60), collectingEntityId: 'org-1', ...over };
}

describe.skipIf(!TEST_DATABASE_URL)('resolveZakatCheckout', () => {
  const world = setUpPublicWorld('zakat_checkout', holder);

  const licence = { validFrom: day(-10), validTo: day(300) };
  const seed = (zakat: unknown, campaigns: CampaignSeed[], over: WorldSeed = {}) =>
    world.seed({
      organisations: [{ id: 'org-1', name: 'Yayasan Contoh Peduli' }, { id: 'org-2' }],
      permits: ['org-1', 'org-2'].map((id) => ({ id: `permit-${id}`, partnerOrganisationId: id, kinds: ['ZAKAT' as const], ...licence })),
      kindAuthorisations: ['org-1', 'org-2'].map((id) => ({ partnerOrganisationId: id, ...licence })),
      settings: [{ key: OPERATIONS_KEY, value: { ...DEFAULT_OPERATIONS, zakat } }],
      campaigns,
      ...over,
    });

  it('is null while the module is off, without looking for a Campaign', async () => {
    await seed({ ...ON, enabled: false }, [campaign({ slug: 'zakat-yayasan' })]);
    const sent = await world.queriesOf(async () => expect(await resolveZakatCheckout(holder.db, NOW)).toBeNull());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('SiteSetting');
  });

  it('returns the nisab, the recipient and the Campaign a payment goes to', async () => {
    await seed(ON, [campaign({ slug: 'zakat-yayasan' })]);
    expect(await resolveZakatCheckout(holder.db, NOW)).toEqual({
      nisabAmount: 85_000_000,
      recipientName: 'Yayasan Contoh Peduli',
      campaign: { slug: 'zakat-yayasan', title: 'Zakat melalui Yayasan Contoh' },
    });
  });

  it('takes the newest Campaign that can collect, passing over one that is past its deadline', async () => {
    await seed(ON, [
      campaign({ slug: 'lama', createdAt: day(-30) }),
      campaign({ slug: 'baru', createdAt: day(-5) }),
      campaign({ slug: 'terbaru-lewat-tenggat', createdAt: day(-1), deadline: day(-1) }),
    ]);
    expect((await resolveZakatCheckout(holder.db, NOW))?.campaign?.slug).toBe('baru');
  });

  it.each([
    ['another Kind', { kind: 'DONATION' as const }],
    ['another recipient', { collectingEntityId: 'org-2' }],
    ['a Demo Campaign', { isDemo: true }],
    ['a Campaign that is not Active', { lifecycleStatus: 'SUSPENDED' as const }],
    ['a Campaign past its deadline', { deadline: day(-1) }],
  ])('never offers %s, and names the recipient anyway', async (_name, over) => {
    await seed(ON, [campaign({ slug: 'bukan-ini', ...over })]);
    expect(await resolveZakatCheckout(holder.db, NOW)).toMatchObject({ campaign: null, recipientName: 'Yayasan Contoh Peduli' });
  });

  it.each([
    ['permit', { permits: [{ id: 'p', partnerOrganisationId: 'org-1', kinds: ['ZAKAT' as const], validFrom: day(-300), validTo: day(-1) }] }],
    ['Kind Authorisation', { kindAuthorisations: [{ partnerOrganisationId: 'org-1', validFrom: day(-300), validTo: day(-1) }] }],
  ])('offers none once the recipient\'s %s lapsed', async (_name, over) => {
    await seed(ON, [campaign({ slug: 'zakat-yayasan' })], over);
    expect((await resolveZakatCheckout(holder.db, NOW))?.campaign).toBeNull();
  });

  it('is null on an unreadable setting', async () => {
    const down = { select: vi.fn(), query: { siteSetting: { findFirst: vi.fn().mockRejectedValue(new Error('down')) } } };
    expect(await resolveZakatCheckout(down as never, NOW)).toBeNull();
  });
});

describe('zakatCheckoutRefusal', () => {
  it('judges nothing for another Kind and reads nothing', async () => {
    const findUnique = vi.fn();
    expect(await zakatCheckoutRefusal({ siteSetting: { findUnique } } as never, { kind: 'WAKAF', collectingEntity: null })).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});
