import { sql } from "drizzle-orm";
import type { Database } from "./index";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Gives the locks back and leaves the connection in a failed transaction. After
 * a bare ROLLBACK it would be in autocommit, and whatever the abandoned work
 * still sends would be saved statement by statement; like this Postgres refuses
 * it all until Drizzle's own ROLLBACK. One simple query, so nothing gets between.
 */
const ABANDON = sql`ROLLBACK; BEGIN; SELECT 1 / 0`;

/** A transaction that did not start, or did not finish, within its limit. */
export class TransactionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransactionLimitError";
  }
}

/**
 * Prisma's `maxWait` and `timeout` for an interactive transaction, which
 * Drizzle has no option for. A transaction that does not get a connection
 * within `maxWaitMs` is refused and never runs. One still open after
 * `timeoutMs` is rolled back there and then: its locks are released while `run`
 * carries on, later statements on it are refused, and the caller gets an error
 * in place of the result.
 */
export function transactionWithin<T>(
  db: Database,
  limits: { maxWaitMs: number; timeoutMs: number },
  run: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let abandoned = false;
    const notStarted = () => new TransactionLimitError("Unable to start a transaction in the given time.");
    const waiting = setTimeout(() => {
      abandoned = true;
      reject(notStarted());
    }, limits.maxWaitMs);

    db.transaction(async (tx) => {
      clearTimeout(waiting);
      if (abandoned) throw notStarted();
      let expired: Promise<unknown> | undefined;
      const running = setTimeout(() => {
        expired = tx.execute(ABANDON).catch(() => {});
      }, limits.timeoutMs);
      try {
        const result = await run(tx);
        if (expired) {
          await expired;
          throw new TransactionLimitError("Transaction already closed: it ran past its timeout.");
        }
        return result;
      } finally {
        clearTimeout(running);
      }
    })
      .finally(() => clearTimeout(waiting))
      .then(resolve, reject);
  });
}
