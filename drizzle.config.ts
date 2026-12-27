import { defineConfig } from "drizzle-kit";

// Drizzle reads the schema; it never writes it. prisma/migrations, applied by
// scripts/migrate.mjs (ADR 0029), is the only way the database changes: there is
// no `out` folder of Drizzle migrations, `push` is never used, and `generate`
// only into a scratch directory, as a draft of the DDL.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  schemaFilter: ["public"],
  tablesFilter: ["!_prisma_migrations"],
  casing: undefined,
});
