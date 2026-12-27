import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { DEFAULT_SITE_SETTINGS } from '@/lib/site-settings';

vi.mock('@/db', () => ({ db: {} }));
const lib = vi.hoisted(() => ({ listPartners: vi.fn() }));
vi.mock('@/lib/partners', () => lib);
vi.mock('@/lib/site-settings', async (original) => ({
  ...(await original<typeof import('@/lib/site-settings')>()),
  resolveSiteSettingsOrDefaults: async () => DEFAULT_SITE_SETTINGS,
}));

import MitraPage from './page';

afterEach(cleanup);

describe('/mitra', () => {
  it('links every partner to its public profile', async () => {
    lib.listPartners.mockResolvedValue([{ id: 'org1', name: 'Yayasan Contoh' }]);
    render(await MitraPage());

    expect(screen.getByRole('heading', { level: 1, name: 'Mitra' })).toBeDefined();
    expect(screen.getByRole('link', { name: /Yayasan Contoh/ })).toHaveAttribute('href', '/lembaga/org1');
  });

  it('says plainly that there is no partner to show yet', async () => {
    lib.listPartners.mockResolvedValue([]);
    render(await MitraPage());

    expect(screen.getByText(/Belum ada mitra/)).toBeDefined();
  });

  it('offers a conversation to organisations and points companies to CSR collaboration', async () => {
    lib.listPartners.mockResolvedValue([]);
    render(await MitraPage());

    expect(screen.getByRole('link', { name: 'Ajukan kemitraan' }).getAttribute('href')).toMatch(/^(mailto:|https:\/\/wa\.me\/)/);
    expect(screen.getByRole('link', { name: 'Kolaborasi CSR' })).toHaveAttribute('href', '/kolaborasi-csr');
  });
});
