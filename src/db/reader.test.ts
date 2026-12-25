// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { isDrizzle } from './reader';

/**
 * Helpers shared by public pages (Drizzle) and money code (Prisma) read a row
 * through whichever client they are handed. Getting it wrong would answer
 * "not set" for the zakat switch or "no beta money" for a progress bar.
 */
describe('isDrizzle', () => {
  it('knows both build-time stand-ins', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.resetModules();
    const { db } = await import('./index');
    const { prisma } = await import('@/lib/prisma');
    vi.unstubAllEnvs();

    expect(isDrizzle(db)).toBe(true);
    expect(isDrizzle(prisma)).toBe(false);
  });

  it('knows the real clients, the contact-protected Prisma one included', async () => {
    const { Pool } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { PrismaPg } = await import('@prisma/adapter-pg');
    const { PrismaClient } = await import('@/generated/prisma/client');
    const { withContactFieldProtection } = await import('@/lib/field-protection');
    // Never connects: nothing is queried.
    const pool = new Pool({ connectionString: 'postgresql://nobody@localhost:1/none' });

    expect(isDrizzle(drizzle({ client: pool }))).toBe(true);
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    expect(isDrizzle(prisma)).toBe(false);
    expect(isDrizzle(withContactFieldProtection(prisma))).toBe(false);
    await pool.end();
  });
});
