// @vitest-environment node
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

/**
 * The Admin and Moderasi layouts answer 404 to someone without the
 * assignment, but the App Router still runs the page under a layout and sends
 * its result with the response. The proxy reads the assignments out of the
 * cookie, which stay as they were at sign-in. So each page that renders on the
 * server has to check for itself, before it reads anything. A page added
 * later is picked up here by its path.
 */

const touched = vi.hoisted(() => [] as string[]);

vi.mock('@/lib/auth', () => ({ getServerSession: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  redirect: () => {
    throw new Error('NEXT_REDIRECT');
  },
  useRouter: () => ({}),
  usePathname: () => '/',
}));
// Any use of the database, through Prisma or Drizzle, is recorded and refused.
const refusing = vi.hoisted(
  () => (name: string) =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (typeof key === 'symbol' || key === 'then') return undefined;
          touched.push(`${name}.${key}`);
          throw new Error(`read ${name}.${key}`);
        },
      },
    ),
);
vi.mock('@/lib/prisma', () => ({ prisma: refusing('prisma') }));
vi.mock('@/db', async (original) => ({ ...(await original<typeof import('@/db')>()), db: refusing('db') }));

import { getServerSession } from '@/lib/auth';

const session = getServerSession as unknown as Mock;

type Page = { default: (props: unknown) => unknown };
const sources = {
  ...import.meta.glob<string>('../app/admin/**/page.tsx', { query: '?raw', import: 'default', eager: true }),
  ...import.meta.glob<string>('../app/moderasi/**/page.tsx', { query: '?raw', import: 'default', eager: true }),
};
const modules = {
  ...import.meta.glob<Page>('../app/admin/**/page.tsx'),
  ...import.meta.glob<Page>('../app/moderasi/**/page.tsx'),
};

// A client page holds no data: it renders in the browser and asks guarded APIs.
const isClientPage = (path: string) => /^\s*['"]use client['"]/.test(sources[path]);
const serverPages = Object.keys(modules).filter((path) => !isClientPage(path));

const props = () => ({
  params: Promise.resolve({ id: 'x', slug: 'x' }),
  searchParams: Promise.resolve({}),
});

beforeEach(() => {
  touched.length = 0;
  session.mockReset();
});

describe('operator pages check the assignment themselves', () => {
  it('finds the pages', () => {
    expect(serverPages.length).toBeGreaterThan(35);
  });

  describe.each(serverPages)('%s', (path) => {
    const other = path.includes('/admin/') ? 'VERIFIER' : 'ADMIN';

    it.each([
      ['signed out', null],
      ['an assignment that was taken away', { user: { id: 'u1', assignments: [] } }],
      ['only the other assignment', { user: { id: 'u1', assignments: [other] } }],
    ])('is not found for %s, before any read', async (_who, value) => {
      session.mockResolvedValue(value);
      const page = (await modules[path]()).default;

      await expect((async () => page(props()))()).rejects.toThrow('NEXT_NOT_FOUND');
      expect(touched).toEqual([]);
    }, 30_000);
  });
});
