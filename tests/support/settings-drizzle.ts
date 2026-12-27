import { partnerOrganisation, siteSetting } from '@/db/schema';
import { rendered } from './db-double';

/**
 * `db` from @/db for unit tests of the settings modules, over one vi.fn per
 * question in the `{ where }` / `{ data }` shape: the SiteSetting row's read,
 * its first insert and its compare-and-set update, and the zakat recipient.
 * The real statements are proven on Postgres (src/app/admin/admin-content.real-db.test.tsx).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => unknown;
export type SettingMocks = {
  siteSetting: { findUnique?: Fn; findMany?: Fn; create?: Fn; updateMany?: Fn };
  partnerOrganisation?: { findUnique?: Fn; findMany?: Fn };
};

export function settingsDrizzle(mocks: () => SettingMocks) {
  return {
    select: () => ({
      from: () => ({ orderBy: async () => (await mocks().partnerOrganisation?.findMany?.()) ?? [] }),
    }),
    query: {
      siteSetting: {
        findFirst: async () => (await mocks().siteSetting.findUnique!({ where: { key: 'operations' } })) ?? undefined,
        findMany: async () => (await mocks().siteSetting.findMany!()) as unknown[],
      },
      partnerOrganisation: {
        findFirst: async ({ where }: { where: unknown }) => {
          const [id] = rendered(where, partnerOrganisation).params;
          const org = (await mocks().partnerOrganisation!.findUnique!({ where: { id } })) as {
            permits: unknown[];
            kindAuthorisations: unknown[];
          } | null;
          return org ? { id, fundraisingPermits: org.permits, kindAuthorisations: org.kindAuthorisations } : undefined;
        },
      },
    },
    insert: (table: typeof siteSetting) => ({
      values: (data: unknown) => {
        const run = async () => {
          await mocks().siteSetting.create!({ data });
          return [] as unknown[];
        };
        return {
          onConflictDoUpdate: ({ set }: { set: unknown }) => mocks().siteSetting.create!({ data, set, table }),
          then: (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) => run().then(resolve, reject),
        };
      },
    }),
    update: () => ({
      set: (data: unknown) => ({
        where: (condition: unknown) => ({
          returning: async () => {
            const [key, updatedAt] = rendered(condition).params as [string, string];
            const { count } = (await mocks().siteSetting.updateMany!({
              where: { key, updatedAt: new Date(`${updatedAt.replace(' ', 'T').replace(/(\+00|Z)?$/, '')}Z`) },
              data,
            })) as { count: number };
            return Array.from({ length: count }, () => ({ key }));
          },
        }),
      }),
    }),
  } as never;
}
