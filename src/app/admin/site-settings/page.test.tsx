import { render, screen, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

// The page checks the assignment itself (operator-pages-check-assignment.test.ts).
vi.mock('@/lib/auth', () => ({ getServerSession: async () => ({ user: { id: 'operator-1', assignments: ['ADMIN'] } }) }));
const stored = vi.hoisted(() => ({ rows: [] as unknown[] }));
// The text visitors see is read through Drizzle, who changed it last through Prisma.
vi.mock('@/db', () => ({ db: { query: { siteSetting: { findMany: async () => stored.rows } } } }));
vi.mock('@/lib/prisma', () => ({ prisma: { siteSetting: { findMany: async () => stored.rows } } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import AdminSiteSettingsPage from './page';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AdminSiteSettingsPage', () => {
  it('shows the text visitors see today for a section nobody has changed', async () => {
    stored.rows = [];

    render(await AdminSiteSettingsPage());

    expect(screen.getByRole('heading', { level: 1, name: 'Pengaturan Laman Publik' })).toBeDefined();
    expect(screen.getByLabelText('Email dukungan')).toHaveValue('halo@fundforindonesia.org');
    expect(screen.getByLabelText('Judul (slide 1)')).toHaveValue(
      'Bantu mereka yang membutuhkan, salurkan donasimu sekarang',
    );
    expect(screen.getAllByText('Belum pernah diubah: teks bawaan yang tampil.')).toHaveLength(5);
  });

  it('shows the stored value and who last changed it', async () => {
    stored.rows = [
      {
        key: 'footer',
        value: { about: 'Teks footer dari Admin.' },
        updatedAt: new Date('2026-10-16T03:00:00Z'),
        updatedBy: { name: 'Ira' },
      },
    ];

    render(await AdminSiteSettingsPage());

    expect(screen.getByLabelText(/Teks "Tentang Fund for Indonesia"/)).toHaveValue('Teks footer dari Admin.');
    expect(screen.getByText(/Terakhir diubah oleh Ira/)).toBeDefined();
  });
});
