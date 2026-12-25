// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/db';
import * as schema from '@/db/schema';
import { programRow } from '../../tests/support/in-memory-program-db';
import { setUpPublicWorld, TEST_DATABASE_URL } from '../../tests/support/public-world';
import { listProgramPortfolio, ProgramNotFoundError, readProgram } from './programs';

/** The public Program reads against a real Postgres (drizzle-migration 03B). */

const holder = vi.hoisted(() => ({ db: null as never as Database }));

describe.skipIf(!TEST_DATABASE_URL)('the public Program reads', () => {
  setUpPublicWorld('programs', holder);

  beforeEach(async () => {
    await holder.db.delete(schema.program);
    await holder.db.insert(schema.program).values([
      programRow({ id: 'p2', slug: 'posyandu', title: 'Posyandu Desa', sector: 'HEALTH' }),
      programRow({ id: 'p1', slug: 'klinik', title: 'Klinik Keliling', sector: 'HEALTH', reportedNote: 'rahasia' }),
      programRow({ id: 'p3', slug: 'sekolah', title: 'Sekolah Lapang', sector: 'EDUCATION' }),
    ]);
  });

  const slugs = (portfolio: Awaited<ReturnType<typeof listProgramPortfolio>>) =>
    portfolio.sectors.map((group) => group.programs.map((program) => program.slug));

  it('groups every Program by Sector, by title within one', async () => {
    const portfolio = await listProgramPortfolio(holder.db);
    expect(slugs(portfolio)).toEqual([['klinik', 'posyandu'], ['sekolah'], [], []]);
    expect(portfolio.total).toBe(3);
    expect(Object.keys(portfolio.sectors[0].programs[0]).sort()).toEqual(
      ['budget', 'location', 'sector', 'slug', 'timeline', 'title'],
    );
  });

  it('narrows to one Sector', async () => {
    const portfolio = await listProgramPortfolio(holder.db, { sector: 'education' });
    expect(slugs(portfolio)).toEqual([[], ['sekolah'], [], []]);
    expect(portfolio.total).toBe(1);
  });

  it('reads one Program by its slug, without the reported figure or its note', async () => {
    const program = await readProgram(holder.db, 'klinik');
    expect(program).toMatchObject({ id: 'p1', title: 'Klinik Keliling', kpis: ['1.000 warga terlayani', 'Rujukan tepat waktu 90%'] });
    expect(program).not.toHaveProperty('reportedNote');
    expect(program).not.toHaveProperty('reportedAmount');
    await expect(readProgram(holder.db, 'tidak-ada')).rejects.toBeInstanceOf(ProgramNotFoundError);
  });

  it('reads a NULL list column as an empty list', async () => {
    await holder.db.update(schema.program).set({ kpis: null, documentation: null });
    expect(await readProgram(holder.db, 'klinik')).toMatchObject({ kpis: [], documentation: [] });
  });
});
