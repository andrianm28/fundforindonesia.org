import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import {
  notifyDonationConfirmed,
  notifyCampaignUpdate,
  notifyPayout,
  notifyRegistrationConfirmed,
  notifyPaymentLapsed,
  notifyRefundCompleted,
  notifyPayoutRevision,
} from './notifications';

// The Settlement's notifications write through Drizzle; hand them to the same
// mocks, one row as `create` and a list as `createMany`, without the createdAt
// stamp (the columns are proven on a real Postgres in the webhook tests).
vi.mock('@/db', async () => {
  const { payoutDb } = await import('../../tests/support/payout-db-mock');
  const { prisma } = await import('@/lib/prisma');
  const db: Record<string, unknown> = {
    // notifyPayout reads its donors and writes their rows in one transaction.
    ...(payoutDb(prisma) as object),
    transaction: async (run: (tx: unknown) => unknown) => run(db),
    insert: () => ({
      values: async (values: Record<string, unknown> | Record<string, unknown>[]) => {
        const { prisma } = await import('@/lib/prisma');
        const strip = ({ createdAt, ...row }: Record<string, unknown>) => {
          expect(createdAt).toBeInstanceOf(Date);
          return row;
        };
        await (Array.isArray(values)
          ? prisma.notification.createMany({ data: values.map(strip) as never })
          : prisma.notification.create({ data: strip(values) as never }));
      },
    }),
  };
  return { db };
});

// Mock prisma
vi.mock('@/lib/prisma', () => ({
  prisma: {
    notification: {
      createMany: vi.fn(),
      create: vi.fn(),
    },
    donation: {
      findMany: vi.fn(),
    },
  },
}));

import { prisma } from '@/lib/prisma';
import { payoutDb } from '../../tests/support/payout-db-mock';

const mockNotificationCreateMany = prisma.notification.createMany as unknown as Mock;
const mockNotificationCreate = prisma.notification.create as unknown as Mock;
const mockDonationFindMany = prisma.donation.findMany as unknown as Mock;

describe('notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationCreateMany.mockResolvedValue({ count: 0 });
    mockNotificationCreate.mockResolvedValue({});
  });

  describe('notifyDonationConfirmed', () => {
    it('should create notifications for both donor and creator', async () => {
      await notifyDonationConfirmed({
        donorId: 'donor-1',
        creatorId: 'creator-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        amount: 50000,
      });

      expect(mockNotificationCreateMany).toHaveBeenCalledWith({
        data: [
          {
            type: 'donation_confirmed',
            title: 'Donasi Berhasil',
            message: 'Donasi Anda sebesar Rp50.000 telah berhasil dikonfirmasi',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
          },
          {
            type: 'donation_confirmed',
            title: 'Donasi Baru',
            message: 'Donasi baru sebesar Rp50.000 untuk campaign "Test Campaign"',
            userId: 'creator-1',
            link: '/campaign/campaign-1',
          },
        ],
      });
    });

    it('should only notify creator when donorId is null (anonymous donation)', async () => {
      await notifyDonationConfirmed({
        donorId: null,
        creatorId: 'creator-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        amount: 100000,
      });

      expect(mockNotificationCreateMany).toHaveBeenCalledWith({
        data: [
          {
            type: 'donation_confirmed',
            title: 'Donasi Baru',
            message: 'Donasi baru sebesar Rp100.000 untuk campaign "Test Campaign"',
            userId: 'creator-1',
            link: '/campaign/campaign-1',
          },
        ],
      });
    });

    it('should format large amounts correctly', async () => {
      await notifyDonationConfirmed({
        donorId: 'donor-1',
        creatorId: 'creator-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Big Campaign',
        amount: 25000000,
      });

      const callData = mockNotificationCreateMany.mock.calls[0][0].data;
      expect(callData[0].message).toContain('Rp25.000.000');
      expect(callData[1].message).toContain('Rp25.000.000');
    });
  });

  describe('notifyCampaignUpdate', () => {
    it('should notify all unique donors of the campaign', async () => {
      mockDonationFindMany.mockResolvedValue([
        { donorId: 'donor-1' },
        { donorId: 'donor-2' },
        { donorId: 'donor-3' },
      ]);

      await notifyCampaignUpdate({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        updateTitle: 'Progress Update',
      });

      expect(mockDonationFindMany).toHaveBeenCalledWith({
        where: { campaignId: 'campaign-1', paymentStatus: 'confirmed', donorId: { not: null } },
        select: { donorId: true },
        distinct: ['donorId'],
      });

      expect(mockNotificationCreateMany).toHaveBeenCalledWith({
        data: [
          {
            type: 'campaign_update',
            title: 'Kabar Terbaru',
            message: 'Test Campaign: Progress Update',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
          },
          {
            type: 'campaign_update',
            title: 'Kabar Terbaru',
            message: 'Test Campaign: Progress Update',
            userId: 'donor-2',
            link: '/campaign/campaign-1',
          },
          {
            type: 'campaign_update',
            title: 'Kabar Terbaru',
            message: 'Test Campaign: Progress Update',
            userId: 'donor-3',
            link: '/campaign/campaign-1',
          },
        ],
      });
    });

    it('should not create notifications when there are no donors', async () => {
      mockDonationFindMany.mockResolvedValue([]);

      await notifyCampaignUpdate({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        updateTitle: 'Progress Update',
      });

      expect(mockNotificationCreateMany).not.toHaveBeenCalled();
    });

    it('should filter out null donorIds', async () => {
      mockDonationFindMany.mockResolvedValue([
        { donorId: 'donor-1' },
        { donorId: null },
        { donorId: 'donor-2' },
      ]);

      await notifyCampaignUpdate({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        updateTitle: 'Update',
      });

      const callData = mockNotificationCreateMany.mock.calls[0][0].data;
      expect(callData).toHaveLength(2);
      expect(callData[0].userId).toBe('donor-1');
      expect(callData[1].userId).toBe('donor-2');
    });
  });

  describe('notifyRegistrationConfirmed', () => {
    it('should create a notification for the volunteer with the trip link', async () => {
      await notifyRegistrationConfirmed({
        volunteerId: 'volunteer-1',
        tripSlug: 'bersih-pantai',
        tripTitle: 'Bersih Pantai',
        amount: 250000,
      });

      expect(mockNotificationCreate).toHaveBeenCalledWith({
        data: {
          type: 'registration_confirmed',
          title: 'Registrasi Berhasil',
          message: 'Registrasi Anda untuk "Bersih Pantai" sebesar Rp250.000 telah berhasil dikonfirmasi',
          userId: 'volunteer-1',
          link: '/volunteer-trip/bersih-pantai',
        },
      });
    });
  });

  describe('notifyPayout', () => {
    it('should notify all unique donors of the campaign', async () => {
      mockDonationFindMany.mockResolvedValue([
        { donorId: 'donor-1' },
        { donorId: 'donor-2' },
      ]);

      await notifyPayout({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        amount: 5000000,
      });

      expect(mockDonationFindMany).toHaveBeenCalledWith({
        where: { campaignId: 'campaign-1', paymentStatus: 'confirmed', donorId: { not: null } },
        select: { donorId: true },
        distinct: ['donorId'],
      });

      expect(mockNotificationCreateMany).toHaveBeenCalledWith({
        data: [
          {
            type: 'disbursement',
            title: 'Pencairan Dana',
            message: 'Pencairan dana sebesar Rp5.000.000 dari campaign "Test Campaign"',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
          },
          {
            type: 'disbursement',
            title: 'Pencairan Dana',
            message: 'Pencairan dana sebesar Rp5.000.000 dari campaign "Test Campaign"',
            userId: 'donor-2',
            link: '/campaign/campaign-1',
          },
        ],
      });
    });

    it('should not create notifications when there are no donors', async () => {
      mockDonationFindMany.mockResolvedValue([]);

      await notifyPayout({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        amount: 1000000,
      });

      expect(mockNotificationCreateMany).not.toHaveBeenCalled();
    });

    it('should filter out null donorIds', async () => {
      mockDonationFindMany.mockResolvedValue([
        { donorId: null },
        { donorId: 'donor-1' },
      ]);

      await notifyPayout({
        campaignId: 'campaign-1',
        campaignTitle: 'Test Campaign',
        amount: 500000,
      });

      const callData = mockNotificationCreateMany.mock.calls[0][0].data;
      expect(callData).toHaveLength(1);
      expect(callData[0].userId).toBe('donor-1');
    });
  });
  describe('notifyPaymentLapsed', () => {
    it('tells a registered donor their payment expired, linking back to the campaign', async () => {
      await notifyPaymentLapsed({
        donorId: 'donor-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Sumur Desa',
        amount: 100_000,
        outcome: 'expired',
      });

      expect(mockNotificationCreate).toHaveBeenCalledTimes(1);
      const data = mockNotificationCreate.mock.calls[0][0].data;
      expect(data).toMatchObject({
        type: 'payment_expired',
        userId: 'donor-1',
        link: '/campaign/campaign-1',
      });
      expect(data.message).toContain('Sumur Desa');
      expect(data.message).toContain('kedaluwarsa');
    });

    it('tells a registered donor their payment failed', async () => {
      await notifyPaymentLapsed({
        donorId: 'donor-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Sumur Desa',
        amount: 100_000,
        outcome: 'failed',
      });

      const data = mockNotificationCreate.mock.calls[0][0].data;
      expect(data).toMatchObject({ type: 'payment_failed', userId: 'donor-1' });
      expect(data.message).toContain('gagal');
    });

    it('creates nothing for a guest donor', async () => {
      await notifyPaymentLapsed({
        donorId: null,
        campaignId: 'campaign-1',
        campaignTitle: 'Sumur Desa',
        amount: 100_000,
        outcome: 'expired',
      });

      expect(mockNotificationCreate).not.toHaveBeenCalled();
    });
  });

  describe('notifyRefundCompleted', () => {
    it('tells a registered donor their refund has been transferred, using the client it is given', async () => {
      const create = vi.fn().mockResolvedValue({});

      await notifyRefundCompleted({ insert: () => ({ values: (data: unknown) => create({ data }) }) } as never, {
        donorId: 'donor-1',
        campaignId: 'campaign-1',
        amount: 50_000,
      });

      expect(create).toHaveBeenCalledTimes(1);
      const data = create.mock.calls[0][0].data;
      expect(data).toMatchObject({ type: 'refund_completed', userId: 'donor-1', link: '/campaign/campaign-1' });
      expect(data.message).toContain('dikembalikan');
      expect(mockNotificationCreate).not.toHaveBeenCalled();
    });

    it('creates nothing for a guest or anonymised donor', async () => {
      const create = vi.fn();
      await notifyRefundCompleted({ insert: () => ({ values: (data: unknown) => create({ data }) }) } as never, {
        donorId: null,
        campaignId: 'campaign-1',
        amount: 50_000,
      });
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('notifyPayoutRevision', () => {
    it("tells the Fundraiser, linking a Campaign's payout screen", async () => {
      const create = vi.fn().mockResolvedValue({});
      const client = {
        notification: { create },
        payout: { findUnique: vi.fn().mockResolvedValue({ volunteerTripId: null, campaign: { slug: 'sumur-desa' } }) },
        volunteerTrip: { findUnique: vi.fn() },
      };

      await notifyPayoutRevision(payoutDb(client), { payoutId: 'p-1', userId: 'fundraiser-1', reason: 'Lampirkan RAB' });

      const data = create.mock.calls[0][0].data;
      expect(data).toMatchObject({ type: 'payout_revision', userId: 'fundraiser-1', link: '/akun/kampanye-saya/sumur-desa/pencairan' });
      expect(data.message).toContain('Lampirkan RAB');
    });

    it('links the Trip screen for a Trip Fee Payout', async () => {
      const create = vi.fn().mockResolvedValue({});
      const client = {
        notification: { create },
        payout: { findUnique: vi.fn().mockResolvedValue({ volunteerTripId: 'trip-1', campaign: null }) },
        volunteerTrip: { findUnique: vi.fn().mockResolvedValue({ slug: 'trip-lombok' }) },
      };

      await notifyPayoutRevision(payoutDb(client), { payoutId: 'p-1', userId: 'fundraiser-1', reason: 'x' });

      expect(create.mock.calls[0][0].data.link).toBe('/akun/volunteer-trip/trip-lombok');
    });
  });
});
