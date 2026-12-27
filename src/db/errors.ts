/**
 * Recognising a Postgres refusal behind a Drizzle query (ADR 0029): drizzle
 * wraps the driver's error in a DrizzleQueryError, so the SQLSTATE sits on
 * `cause`.
 */

/** A unique constraint refused the write (SQLSTATE 23505, Prisma's P2002). */
export function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { cause } = error as { cause?: unknown };
  return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "23505";
}

/** A foreign key refused the write (SQLSTATE 23503, Prisma's P2003). */
export function isForeignKeyViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { cause } = error as { cause?: unknown };
  return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "23503";
}
