import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('@/db', () => ({ db: {} }));
const lib = vi.hoisted(() => ({ listStories: vi.fn() }));
vi.mock('@/lib/stories', () => lib);

import StoriesPage from './page';

const show = async (page?: string | string[]) => render(await StoriesPage({ searchParams: Promise.resolve({ page }) }));
const story = (over = {}) => ({
  id: 's1',
  title: 'Sumur sudah mengalir',
  content: 'Warga kini punya air bersih.',
  images: ['/uploads/sumur.jpg'],
  createdAt: new Date('2026-12-01T18:00:00Z'),
  campaign: { slug: 'sumur-desa', title: 'Sumur Desa' },
  ...over,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('/stories', () => {
  it('shows each story with its date in WIB, photo, text and a link to its Campaign', async () => {
    lib.listStories.mockResolvedValue({ stories: [story()], totalPages: 1 });
    await show();

    expect(screen.getByRole('heading', { level: 1, name: 'Stories' })).toBeDefined();
    expect(screen.getByRole('heading', { level: 2, name: 'Sumur sudah mengalir' })).toBeDefined();
    expect(screen.getByText('2 Des 2026')).toBeDefined();
    expect(screen.getByText('Warga kini punya air bersih.')).toBeDefined();
    expect(screen.getByRole('img')).toHaveAttribute('src', '/uploads/sumur.jpg');
    expect(screen.getByRole('link', { name: 'Sumur Desa' })).toHaveAttribute('href', '/campaign/sumur-desa');
    expect(screen.queryByRole('navigation', { name: 'Halaman stories' })).toBeNull();
  });

  it('says there is no story yet and points to the Campaigns', async () => {
    lib.listStories.mockResolvedValue({ stories: [], totalPages: 0 });
    await show();

    expect(screen.getByText(/Belum ada kabar/)).toBeDefined();
    expect(screen.getByRole('link', { name: 'Lihat Campaign' })).toHaveAttribute('href', '/explore/all');
  });

  it('links to the neighbouring pages', async () => {
    lib.listStories.mockResolvedValue({ stories: [story()], totalPages: 3 });
    await show('2');

    expect(lib.listStories).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ page: 2 }));
    expect(screen.getByRole('link', { name: 'Lebih baru' })).toHaveAttribute('href', '/stories');
    expect(screen.getByRole('link', { name: 'Lebih lama' })).toHaveAttribute('href', '/stories?page=3');
  });

  it.each([['abc'], ['-1'], ['0'], ['1.5'], ['99999999999999999999'], [['2', '3']]])('reads page=%s as the first page', async (page) => {
    lib.listStories.mockResolvedValue({ stories: [], totalPages: 0 });
    await show(page);

    expect(lib.listStories).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ page: 1 }));
  });
});
