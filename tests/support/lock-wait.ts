import type { Pool } from 'pg';

/**
 * Waits until `count` statements of this database are blocked on a lock, or
 * until `command` settles without ever waiting, and returns the blocked
 * statements. Polls pg_stat_activity, so a lock test needs no sleep of a
 * guessed length and says which statement did the waiting.
 */
export async function blockedStatements(pool: Pool, count: number, command: Promise<unknown>): Promise<string[]> {
  let settled = false;
  void command.then(
    () => (settled = true),
    () => (settled = true),
  );
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await pool.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows.length >= count || settled || Date.now() > deadline) return rows.map((row) => row.query);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
