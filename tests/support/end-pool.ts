import type { Pool } from 'pg';

/**
 * Ends a test's pool before its database is dropped. `end` resolves before the
 * idle sockets have closed, and `DROP DATABASE ... WITH (FORCE)` then ends
 * those sessions (57P01), which would surface as an uncaught error.
 */
export async function endPool(pool: Pool | undefined): Promise<void> {
  pool?.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  await pool?.end();
}
