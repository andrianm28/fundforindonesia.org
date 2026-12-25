import { render, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

/**
 * A zakat Campaign's public page exists only while the zakat module is ON
 * (PKS pemenuhan 19, ADR 0028): while OFF it is the same 404 as a Campaign
 * that does not exist.
 */

const holder = vi.hoisted(() => ({ operations: null as unknown }));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    platformFeeRule: { findFirst: vi.fn() },
    platformFeeThreshold: { findFirst: vi.fn() },
    escrowHoldSetting: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock('@/db', async () => ({ db: (await import('../../../../tests/support/public-db-stub')).publicDbStub(holder) }));
vi.mock('@/db/campaign-detail', async (original) => ({
  ...(await original<typeof import('@/db/campaign-detail')>()),
  campaignDetail: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('@/components/campaign/CampaignDetailView', () => ({ CampaignDetailView: () => null }));
vi.mock('@/components/shared/SEOHead', () => ({ StructuredData: () => null }));

import { db } from '@/db';
import { campaignDetail } from '@/db/campaign-detail';
import CampaignDetailPage from './page';

function row(kind: string) {
  return {
    id: 'campaign-1',
    slug: 'zakat-yayasan',
    title: 'Zakat melalui Yayasan',
    description: 'Deskripsi',
    story: '<p>Cerita</p>',
    coverImage: 'https://example.com/a.jpg',
    targetAmount: 10_000_000,
    collectedAmount: 0,
    category: 'lingkungan',
    kind,
    lifecycleStatus: 'ACTIVE',
    isUrgent: false,
    isDemo: false,
    deadline: null,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    creator: { id: 'u1', name: 'Budi', avatar: null },
    donationCount: 0,
  };
}

const ON = {
  donationsOpen: true,
  maintenance: { on: false, message: '' },
  zakat: { enabled: true, nisabAmount: 85_000_000, recipientOrganisationId: 'org-1' },
  history: [],
};

const open = () => CampaignDetailPage({ params: Promise.resolve({ slug: 'zakat-yayasan' }) });

beforeEach(() => {
  holder.operations = null;
});
afterEach(cleanup);

describe('the page of a zakat Campaign', () => {
  it('is a 404 while the module is OFF (the default)', async () => {
    vi.mocked(campaignDetail).mockResolvedValue(row('ZAKAT') as never);
    await expect(open()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('renders while the module is ON', async () => {
    holder.operations = ON;
    vi.mocked(campaignDetail).mockResolvedValue(row('ZAKAT') as never);
    render(await open());
  });

  it('never asks about zakat for a Campaign of another Kind', async () => {
    vi.mocked(db.query.siteSetting.findFirst).mockClear();
    vi.mocked(campaignDetail).mockResolvedValue(row('DONATION') as never);
    render(await open());
    expect(db.query.siteSetting.findFirst).not.toHaveBeenCalled();
  });
});
