import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

// Prisma is left for the notification generators (src/lib/notifications.ts).
vi.mock('@/lib/prisma', () => ({
  prisma: {
    notification: {
      createMany: vi.fn(),
    },
    donation: {
      findMany: vi.fn(),
    },
  },
}));

// Mock the hashing wrapper (real cost/compat is covered in password-hash.test.ts)
vi.mock('@/lib/password-hash', () => ({
  hashPassword: vi.fn().mockResolvedValue('$2a$12$hashed_password_value'),
}));

vi.mock('@/db', async () => ({ db: (await import('../../../tests/support/db-double')).dbDouble }));

// Mock auth
vi.mock('@/lib/auth', () => ({
  getServerSession: vi.fn(),
}));

import { prisma } from '@/lib/prisma';
import { hashPassword } from '@/lib/password-hash';
import { notification } from '@/db/schema';
import { rendered, statements } from '../../../tests/support/db-double';
import { getServerSession } from '@/lib/auth';
import { POST as registerPOST } from '@/app/api/auth/register/route';
import { GET as notificationsGET } from '@/app/api/notifications/route';
import { PATCH as notificationsReadPATCH } from '@/app/api/notifications/read/route';
import { GET as unreadCountGET } from '@/app/api/notifications/unread-count/route';
import {
  notifyDonationConfirmed,
  notifyCampaignUpdate,
  notifyPayout,
} from '@/lib/notifications';

const mockGetServerSession = getServerSession as unknown as Mock;
/** The inserts into one table, in order. */
const inserted = (table: string) => statements.insert.mock.calls.map(([s]) => s).filter((s) => s.table === table);
const mockNotificationCreateMany = prisma.notification.createMany as unknown as Mock;
const mockDonationFindMany = prisma.donation.findMany as unknown as Mock;
const mockBcryptHash = hashPassword as unknown as Mock;

function createRequest(url: string, options?: ConstructorParameters<typeof NextRequest>[1]): NextRequest {
  return new NextRequest(`http://localhost:3000${url}`, options);
}

describe('Auth & Notifications Integration Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statements.select.mockResolvedValue([]);
    statements.insert.mockResolvedValue([]);
    statements.update.mockResolvedValue([]);
    mockNotificationCreateMany.mockResolvedValue({ count: 0 });
  });

  // ─── Registration Tests ───────────────────────────────────────────────

  describe('Registration: POST /api/auth/register', () => {
    it('should create a user with no password on successful registration', async () => {
      statements.insert.mockImplementation(async ({ table, values }) =>
        table === 'User' ? [{ id: 'user-1', ...(values as object) }] : [],
      );

      const req = createRequest('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'John Doe',
          email: 'john@example.com',
          password: 'securepass123',
          acceptTerms: true,
          acceptPrivacy: true,
        }),
      });

      const res = await registerPOST(req);
      const body = await res.json();

      expect(res.status).toBe(201);
      expect(body.message).toBe('Registrasi berhasil');
      expect(body.user.email).toBe('john@example.com');
      expect(body.user.name).toBe('John Doe');

      // A password sent at registration is ignored (ADR 0026): the account is
      // entered only through a code mailed to the address. The address is
      // sealed rather than in the clear (ADR 0012).
      expect(mockBcryptHash).not.toHaveBeenCalled();
      const [{ values }] = inserted('User');
      expect(values).toMatchObject({ name: 'John Doe', password: null });
      expect(values).not.toHaveProperty('email');
      expect(values!.emailHmac).toBeDefined();
    });

    it('should return 409 for duplicate email', async () => {
      statements.select.mockResolvedValue([{ id: 'existing-user' }]);

      const req = createRequest('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Another User',
          email: 'existing@example.com',
          password: 'password123',
          acceptTerms: true,
          acceptPrivacy: true,
        }),
      });

      const res = await registerPOST(req);
      const body = await res.json();

      expect(res.status).toBe(409);
      expect(body.message).toBe('Email sudah terdaftar');
      // Should NOT have attempted to create the user
      expect(statements.insert).not.toHaveBeenCalled();
    });

    it('should return 400 with field errors for missing required fields', async () => {
      // Missing all fields
      const req1 = createRequest('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const res1 = await registerPOST(req1);
      const body1 = await res1.json();

      expect(res1.status).toBe(400);
      expect(body1.message).toBe('Validasi gagal');
      expect(body1.errors).toBeDefined();
      expect(body1.errors.name).toBeDefined();
      expect(body1.errors.email).toBeDefined();
      // Password is optional now: sign-in is by mailed code (ADR 0026).
      expect(body1.errors.password).toBeUndefined();

      // Missing name only
      const req2 = createRequest('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com', password: '12345678' }),
      });

      const res2 = await registerPOST(req2);
      const body2 = await res2.json();

      expect(res2.status).toBe(400);
      expect(body2.errors.name).toBeDefined();

      // Invalid email format
      const req3 = createRequest('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test', email: 'not-an-email', password: '12345678' }),
      });

      const res3 = await registerPOST(req3);
      const body3 = await res3.json();

      expect(res3.status).toBe(400);
      expect(body3.errors.email).toBe('Format email tidak valid');

    });
  });

  // ─── Notifications GET Tests ──────────────────────────────────────────

  describe('Notifications: GET /api/notifications', () => {
    it('should return user notifications paginated', async () => {
      mockGetServerSession.mockResolvedValue({
        user: { id: 'user-1', email: 'test@example.com', name: 'Test' },
      });

      const mockNotifications = [
        {
          id: 'notif-1',
          type: 'donation_confirmed',
          title: 'Donasi Berhasil',
          message: 'Donasi Anda berhasil',
          isRead: false,
          link: '/campaign/test',
          createdAt: new Date('2024-01-02'),
        },
        {
          id: 'notif-2',
          type: 'campaign_update',
          title: 'Kabar Terbaru',
          message: 'Update campaign',
          isRead: true,
          link: '/campaign/test',
          createdAt: new Date('2024-01-01'),
        },
      ];

      statements.select.mockImplementation(async ({ fields }) =>
        fields && 'total' in fields ? [{ total: 5 }] : mockNotifications,
      );

      const req = createRequest('/api/notifications?page=1&limit=2');
      const res = await notificationsGET(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.notifications).toHaveLength(2);
      expect(body.total).toBe(5);
      expect(body.page).toBe(1);
      expect(body.limit).toBe(2);
      expect(body.totalPages).toBe(3);

      // The query carries the caller's id, newest first, and the page asked for.
      const [list] = statements.select.mock.calls[0]!;
      expect(rendered(list.where, notification)).toEqual({ sql: '"Notification"."userId" = $1', params: ['user-1'] });
      expect(list).toMatchObject({ offset: 0, limit: 2 });
    });

    it('should return 401 when not authenticated', async () => {
      mockGetServerSession.mockResolvedValue(null);

      const req = createRequest('/api/notifications');
      const res = await notificationsGET(req);
      const body = await res.json();

      expect(res.status).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });
  });

  // ─── Notifications Read Tests ─────────────────────────────────────────

  describe('Notifications: PATCH /api/notifications/read', () => {
    it('should mark specific notifications as read', async () => {
      mockGetServerSession.mockResolvedValue({
        user: { id: 'user-1', email: 'test@example.com', name: 'Test' },
      });
      statements.update.mockResolvedValue([{ id: 'notif-1' }, { id: 'notif-2' }]);

      const req = createRequest('/api/notifications/read', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notificationIds: ['notif-1', 'notif-2'] }),
      });

      const res = await notificationsReadPATCH(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.updatedCount).toBe(2);

      // Only the caller's unread ones among the ids asked for.
      const [update] = statements.update.mock.calls[0]!;
      expect(update.values).toEqual({ isRead: true });
      expect(rendered(update.where)).toEqual({
        sql: '("Notification"."userId" = $1 and "Notification"."isRead" = $2 and "Notification"."id" in ($3, $4))',
        params: ['user-1', false, 'notif-1', 'notif-2'],
      });
    });

    it('should mark all as read when no IDs provided', async () => {
      mockGetServerSession.mockResolvedValue({
        user: { id: 'user-1', email: 'test@example.com', name: 'Test' },
      });
      statements.update.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ id: `notif-${i}` })));

      const req = createRequest('/api/notifications/read', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const res = await notificationsReadPATCH(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.updatedCount).toBe(5);

      // Should NOT have the id filter when no IDs provided
      const [update] = statements.update.mock.calls[0]!;
      expect(update.values).toEqual({ isRead: true });
      expect(rendered(update.where)).toEqual({
        sql: '("Notification"."userId" = $1 and "Notification"."isRead" = $2)',
        params: ['user-1', false],
      });
    });

    it('should return 401 when not authenticated', async () => {
      mockGetServerSession.mockResolvedValue(null);

      const req = createRequest('/api/notifications/read', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      const res = await notificationsReadPATCH(req);
      const body = await res.json();

      expect(res.status).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });
  });

  // ─── Unread Count Tests ───────────────────────────────────────────────

  describe('Notifications: GET /api/notifications/unread-count', () => {
    it('should return correct unread count', async () => {
      mockGetServerSession.mockResolvedValue({
        user: { id: 'user-1', email: 'test@example.com', name: 'Test' },
      });
      statements.select.mockResolvedValue([{ unread: 3 }]);

      const res = await unreadCountGET();
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.count).toBe(3);

      // Verify it counts only unread notifications for the user
      expect(rendered(statements.select.mock.calls[0]![0].where)).toEqual({
        sql: '("Notification"."userId" = $1 and "Notification"."isRead" = $2)',
        params: ['user-1', false],
      });
    });

    it('should return 0 when no unread notifications', async () => {
      mockGetServerSession.mockResolvedValue({
        user: { id: 'user-1', email: 'test@example.com', name: 'Test' },
      });
      statements.select.mockResolvedValue([{ unread: 0 }]);

      const res = await unreadCountGET();
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.count).toBe(0);
    });

    it('should return 401 when not authenticated', async () => {
      mockGetServerSession.mockResolvedValue(null);

      const res = await unreadCountGET();
      const body = await res.json();

      expect(res.status).toBe(401);
      expect(body.error).toBe('Unauthorized');
    });
  });

  // ─── Notification Generation Tests ────────────────────────────────────

  describe('Notification Generation Utilities', () => {
    it('should create correct notifications for donation confirmation', async () => {
      await notifyDonationConfirmed({
        donorId: 'donor-1',
        creatorId: 'creator-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Bantu Anak Yatim',
        amount: 100000,
      });

      expect(inserted('Notification').map((statement) => statement.values)).toEqual([
        [
          {
            type: 'donation_confirmed',
            title: 'Donasi Berhasil',
            message: 'Donasi Anda sebesar Rp100.000 telah berhasil dikonfirmasi',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
            createdAt: expect.any(Date),
          },
          {
            type: 'donation_confirmed',
            title: 'Donasi Baru',
            message: 'Donasi baru sebesar Rp100.000 untuk campaign "Bantu Anak Yatim"',
            userId: 'creator-1',
            link: '/campaign/campaign-1',
            createdAt: expect.any(Date),
          },
        ],
      ]);
    });

    it('should create notifications for campaign updates to all donors', async () => {
      mockDonationFindMany.mockResolvedValue([
        { donorId: 'donor-1' },
        { donorId: 'donor-2' },
      ]);

      await notifyCampaignUpdate({
        campaignId: 'campaign-1',
        campaignTitle: 'Bantu Anak Yatim',
        updateTitle: 'Dana telah disalurkan',
      });

      expect(mockNotificationCreateMany).toHaveBeenCalledWith({
        data: [
          {
            type: 'campaign_update',
            title: 'Kabar Terbaru',
            message: 'Bantu Anak Yatim: Dana telah disalurkan',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
          },
          {
            type: 'campaign_update',
            title: 'Kabar Terbaru',
            message: 'Bantu Anak Yatim: Dana telah disalurkan',
            userId: 'donor-2',
            link: '/campaign/campaign-1',
          },
        ],
      });
    });

    it('should create notifications for disbursements to all donors', async () => {
      statements.select.mockResolvedValueOnce([
        { donorId: 'donor-1' },
        { donorId: 'donor-2' },
        { donorId: 'donor-3' },
      ]);

      await notifyPayout({
        campaignId: 'campaign-1',
        campaignTitle: 'Bantu Anak Yatim',
        amount: 10000000,
      });

      expect(inserted('Notification')[0]!.values).toEqual([
          {
            type: 'disbursement',
            title: 'Pencairan Dana',
            message: 'Pencairan dana sebesar Rp10.000.000 dari campaign "Bantu Anak Yatim"',
            userId: 'donor-1',
            link: '/campaign/campaign-1',
          },
          {
            type: 'disbursement',
            title: 'Pencairan Dana',
            message: 'Pencairan dana sebesar Rp10.000.000 dari campaign "Bantu Anak Yatim"',
            userId: 'donor-2',
            link: '/campaign/campaign-1',
          },
          {
            type: 'disbursement',
            title: 'Pencairan Dana',
            message: 'Pencairan dana sebesar Rp10.000.000 dari campaign "Bantu Anak Yatim"',
            userId: 'donor-3',
            link: '/campaign/campaign-1',
          },
        ].map((row) => ({ ...row, createdAt: expect.any(Date) })));
    });

    it('should skip donor notification for anonymous donations (null donorId)', async () => {
      await notifyDonationConfirmed({
        donorId: null,
        creatorId: 'creator-1',
        campaignId: 'campaign-1',
        campaignTitle: 'Bantu Anak Yatim',
        amount: 50000,
      });

      // Should only have the creator notification
      expect(inserted('Notification').map((statement) => statement.values)).toEqual([
        [
          {
            type: 'donation_confirmed',
            title: 'Donasi Baru',
            message: 'Donasi baru sebesar Rp50.000 untuk campaign "Bantu Anak Yatim"',
            userId: 'creator-1',
            link: '/campaign/campaign-1',
            createdAt: expect.any(Date),
          },
        ],
      ]);
    });
  });
});
