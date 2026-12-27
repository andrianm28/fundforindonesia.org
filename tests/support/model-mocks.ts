/**
 * The module a unit test fills, with `vi.mock`, with its bag of vi.fn()s per
 * question (`prisma.campaign.findUnique` and the like, the shape the tests'
 * answers were written in). Adapters such as drizzle-over-prisma-mocks.ts hand
 * those answers to the `db` under test. No application code imports this.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const prisma: any = {};
export default prisma;
