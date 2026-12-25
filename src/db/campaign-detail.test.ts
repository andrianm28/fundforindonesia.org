// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setUpPublicWorld, TEST_DATABASE_URL } from '../../tests/support/public-world';
import * as schema from './schema';
import type { Database } from './index';
import {
  campaignDetail,
  campaignHeadline,
  latestSuspensionReason,
  pendingVerificationRequestId,
} from './campaign-detail';

/** The Campaign detail reads against a real Postgres (drizzle-migration 03B). */

const holder = vi.hoisted(() => ({ db: null as never as Database }));

describe.skipIf(!TEST_DATABASE_URL)('Campaign detail reads', () => {
  const world = setUpPublicWorld('campaign_detail', holder);
  const at = (iso: string) => new Date(iso);

  beforeEach(async () => {
    await world.seed({
      users: [{ id: 'ibu-sri', name: 'Ibu Sri', avatar: '/sri.jpg' }],
      organisations: [{ id: 'org-1', name: 'Yayasan Contoh' }, { id: 'org-2' }],
      permits: [
        { id: 'permit-1', partnerOrganisationId: 'org-1', kinds: ['DONATION', 'ZAKAT'] },
        { id: 'permit-2', partnerOrganisationId: 'org-2' },
      ],
      kindAuthorisations: [{ partnerOrganisationId: 'org-1' }],
      campaigns: [
        { slug: 'sumur', title: 'Sumur Desa', creatorId: 'ibu-sri', collectingEntityId: 'org-1', deadline: at('2027-03-01T10:30:00.123Z') },
        { slug: 'lain' },
      ],
    });
  });

  it('reads the Campaign with its Fundraiser, its Collecting Entity and that entity\'s own permits', async () => {
    const detail = await campaignDetail(holder.db, 'sumur');

    expect(detail).toMatchObject({ id: 'sumur', title: 'Sumur Desa', deadline: at('2027-03-01T10:30:00.123Z') });
    // No email, no phone: the Fundraiser is three public columns.
    expect(detail!.creator).toEqual({ id: 'ibu-sri', name: 'Ibu Sri', avatar: '/sri.jpg' });
    expect(detail!.collectingEntity).toEqual({
      id: 'org-1',
      name: 'Yayasan Contoh',
      permits: [{ kinds: ['DONATION', 'ZAKAT'], validFrom: at('2026-01-01T00:00:00Z'), validTo: at('2026-12-31T00:00:00Z') }],
      kindAuthorisations: [{ kind: 'ZAKAT', validFrom: at('2026-01-01T00:00:00Z'), validTo: at('2026-12-31T00:00:00Z') }],
    });
  });

  it('reads the headline of the Campaign the slug names, and nothing else of it', async () => {
    expect(await campaignHeadline(holder.db, 'sumur')).toEqual({
      title: 'Sumur Desa',
      description: 'deskripsi',
      coverImage: '/cover.jpg',
      kind: 'DONATION',
      lifecycleStatus: 'ACTIVE',
      deadline: at('2027-03-01T10:30:00.123Z'),
    });
  });

  it('answers null for an unknown slug, and a null entity for a Campaign that names none', async () => {
    expect(await campaignDetail(holder.db, 'tidak-ada')).toBeNull();
    expect(await campaignHeadline(holder.db, 'tidak-ada')).toBeNull();
    expect((await campaignDetail(holder.db, 'lain'))!.collectingEntity).toBeNull();
  });

  it('reads a NULL list column as an empty list', async () => {
    await holder.db.update(schema.campaign).set({ galleryImages: null });
    await holder.db.update(schema.fundraisingPermit).set({ kinds: null });

    const detail = await campaignDetail(holder.db, 'sumur');

    expect(detail!.galleryImages).toEqual([]);
    expect(detail!.collectingEntity!.permits[0].kinds).toEqual([]);
  });

  it('counts confirmed Donations of this Campaign once each, leaving out any with a sandbox Payment', async () => {
    const donation = (id: string, over: Partial<typeof schema.donation.$inferInsert> = {}) => ({
      id, amount: 10_000, paymentMethod: 'qris', paymentStatus: 'confirmed', campaignId: 'sumur', ...over,
    });
    const payment = (donationId: string, n: number, sandbox: boolean, status: 'PAID' | 'EXPIRED' = 'PAID') => ({
      donationId, provider: 'test', method: 'qris', providerRef: `${donationId}-${n}`, amount: 10_000, status, sandbox,
    });
    await holder.db.insert(schema.donation).values([
      donation('nyata'),
      donation('tanpa-payment'),
      donation('uji'),
      donation('campuran'),
      donation('menunggu', { paymentStatus: 'pending' }),
      donation('campaign-lain', { campaignId: 'lain' }),
    ]);
    await holder.db.insert(schema.payment).values([
      payment('nyata', 1, false, 'EXPIRED'),
      payment('nyata', 2, false),
      payment('uji', 1, true),
      payment('campuran', 1, false, 'EXPIRED'),
      payment('campuran', 2, true),
    ]);

    expect((await campaignDetail(holder.db, 'sumur'))!.donationCount).toBe(2);
  });

  it('gives the reason of the latest SUSPENDED change of this Campaign, or null', async () => {
    const change = (campaignId: string, action: 'SUSPENDED' | 'SUSPENSION_LIFTED', reason: string | null, day: string) => ({
      campaignId, action, reason, actorId: 'fundraiser', capacity: 'ADMIN' as const, createdAt: at(`2026-08-${day}T00:00:00Z`),
    });
    expect(await latestSuspensionReason(holder.db, 'sumur')).toBeNull();
    await holder.db.insert(schema.campaignStatusChange).values([
      change('sumur', 'SUSPENDED', 'lama', '01'),
      change('sumur', 'SUSPENDED', 'terbaru', '10'),
      change('sumur', 'SUSPENSION_LIFTED', 'dicabut', '12'),
      change('lain', 'SUSPENDED', 'campaign lain', '20'),
    ]);

    expect(await latestSuspensionReason(holder.db, 'sumur')).toBe('terbaru');
  });

  it('finds the PENDING Verification Request of this Campaign only', async () => {
    const request = (id: string, campaignId: string, outcome: 'PENDING' | 'REJECTED') => ({
      id, campaignId, outcome, checklist: {}, isFirst: true, submittedById: 'fundraiser',
    });
    await holder.db.insert(schema.verificationRequest).values([
      request('ditolak', 'sumur', 'REJECTED'),
      request('milik-lain', 'lain', 'PENDING'),
    ]);
    expect(await pendingVerificationRequestId(holder.db, 'sumur')).toBeNull();

    await holder.db.insert(schema.verificationRequest).values([request('menunggu', 'sumur', 'PENDING')]);
    expect(await pendingVerificationRequestId(holder.db, 'sumur')).toBe('menunggu');
  });
});
