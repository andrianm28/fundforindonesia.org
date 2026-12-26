// The migration runner (ADR 0029): applies prisma/migrations/*/migration.sql
// and records them in `_prisma_migrations` in Prisma's own format, so a
// database migrated by either one reads as up to date to the other. That keeps
// production from re-running anything, and keeps a rollback to an image that
// still runs `prisma migrate deploy` working.
//
//   node scripts/migrate.mjs           apply every pending migration
//   node scripts/migrate.mjs status    list applied, pending and failed (reads only)
//
// DATABASE_URL names the database (or .env in the working directory, when the
// variable is unset). Plain ESM with one dependency, `pg`: the migrate image
// installs nothing else.
//
// Nothing printed here carries the URL, a credential or a row value.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

/** Prisma's own advisory lock, so the two can never run at once. */
export const LOCK_ID = 72707369;
const LOCK_TIMEOUT_MS = 10_000;

export const DEFAULT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../prisma/migrations");

/** The table as Prisma 7.10 creates it, recorded from the wire. */
export const CREATE_TABLE = `CREATE TABLE _prisma_migrations (
    id                      VARCHAR(36) PRIMARY KEY NOT NULL,
    checksum                VARCHAR(64) NOT NULL,
    finished_at             TIMESTAMPTZ,
    migration_name          VARCHAR(255) NOT NULL,
    logs                    TEXT,
    rolled_back_at          TIMESTAMPTZ,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_steps_count     INTEGER NOT NULL DEFAULT 0
);
`;

/** A failure whose message is safe to print. */
export class MigrateError extends Error {}

/**
 * Splits a script at its top-level semicolons. Each piece keeps the comments
 * and blank lines before its statement. `words` is the piece's code with
 * comments, strings and quoted identifiers blanked.
 */
function scan(sql) {
  const pieces = [];
  let start = 0;
  let words = "";
  let depth = 0;
  let i = 0;
  const skipTo = (end) => {
    i = end === -1 ? sql.length : end;
    words += " ";
  };
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const eol = sql.indexOf("\n", i);
      skipTo(eol === -1 ? -1 : eol);
    } else if (c === "/" && next === "*") {
      let level = 1;
      let j = i + 2;
      while (j < sql.length && level > 0) {
        const open = sql.startsWith("/*", j);
        if (open || sql.startsWith("*/", j)) {
          level += open ? 1 : -1;
          j += 2;
        } else j++;
      }
      skipTo(j);
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /(^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j++;
      }
      skipTo(j + 1);
    } else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const tag = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        skipTo(close === -1 ? -1 : close + tag.length);
      } else {
        words += c;
        i++;
      }
    } else {
      if (c === "(") depth++;
      if (c === ")") depth--;
      words += c;
      i++;
      if (c === ";" && depth <= 0) {
        pieces.push({ text: sql.slice(start, i), words });
        start = i;
        words = "";
      }
    }
  }
  // What follows the last semicolon is a statement only if it has code.
  if (words.trim()) pieces.push({ text: sql.slice(start), words });
  return pieces;
}

/**
 * The queries a migration file is sent as, mirroring `prisma migrate deploy`
 * (probed on 7.10.1, and recorded per file in
 * tests/support/prisma-migrate-recording.json): one simple query per statement,
 * each committing on its own unless the file says BEGIN. A file Prisma's SQL
 * parser cannot read is sent whole, in one query and so one implicit
 * transaction; of what this repository writes, that is a `DO` block.
 */
export function planQueries(sql) {
  const pieces = scan(sql);
  const whole = pieces.some((p) => /^\s*DO\b/i.test(p.words) || /\bBEGIN\s+ATOMIC\b/i.test(p.words));
  return whole || pieces.length === 0 ? [sql] : pieces.map((p) => p.text);
}

export function readMigrations(dir = DEFAULT_DIR) {
  if (!existsSync(dir)) throw new MigrateError("The migrations directory does not exist.");
  const migrations = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const file = join(dir, name, "migration.sql");
      if (!existsSync(file)) throw new MigrateError(`Migration ${name} has no migration.sql.`);
      const bytes = readFileSync(file);
      return { name, sql: bytes.toString("utf8"), checksum: createHash("sha256").update(bytes).digest("hex") };
    });
  // An empty list would read every applied migration as merely "newer".
  if (migrations.length === 0) throw new MigrateError("No migrations found in the migrations directory.");
  return migrations;
}

/**
 * What the URL asks for that `pg` would read differently from Prisma.
 * `schema` is Prisma's own parameter; sslmode follows Prisma: "prefer" when
 * absent, and no certificate check unless one is asked for.
 */
export function connectionSettings(url) {
  const param = (name) => {
    const found = url.match(new RegExp(`[?&]${name}=([^&]*)`));
    return found ? decodeURIComponent(found[1]) : undefined;
  };
  const sslmode = param("sslmode") ?? "prefer";
  const strict = param("sslaccept") === "strict" || sslmode === "verify-ca" || sslmode === "verify-full";
  return {
    schema: param("schema"),
    sslmode,
    ssl: sslmode === "disable" ? false : { rejectUnauthorized: strict },
    // Only the SSL parameters are taken out: `pg` would let them override `ssl`.
    connectionString: url
      .replace(/([?&])(?:sslmode|sslaccept)=[^&]*(?=&|$)/g, "$1")
      .replace(/([?&])&+/g, "$1")
      .replace(/[?&]+$/, ""),
  };
}

async function connect(url) {
  const settings = connectionSettings(url);
  const open = async (ssl) => {
    const client = new pg.Client({
      connectionString: settings.connectionString,
      ssl,
      connectionTimeoutMillis: 10_000,
    });
    // A dropped connection fails the query in flight; this stops it from also
    // ending the process with the driver's own message.
    client.on("error", () => {});
    await client.connect();
    return client;
  };
  try {
    try {
      return { client: await open(settings.ssl), schema: settings.schema };
    } catch (error) {
      if (settings.sslmode !== "prefer" || !/does not support SSL/.test(error.message)) throw error;
      return { client: await open(false), schema: settings.schema };
    }
  } catch (error) {
    // The driver's messages name the user, the host and sometimes the URL.
    const code = typeof error?.code === "string" ? ` (${error.code})` : "";
    throw new MigrateError(`Could not connect to the database${code}. Check DATABASE_URL and that Postgres is up.`);
  }
}

const quoteIdent = (name) => `"${name.replaceAll('"', '""')}"`;

async function tableNames(client, schema) {
  const { rows } = await client.query(
    `SELECT tbl.relname AS name FROM pg_class AS tbl
       JOIN pg_namespace AS namespace ON namespace.oid = tbl.relnamespace
      WHERE tbl.relkind = 'r' AND namespace.nspname = $1`,
    [schema ?? "public"],
  );
  return rows.map((row) => row.name);
}

async function readRows(client) {
  const { rows } = await client.query(
    `SELECT id, checksum, finished_at, migration_name, rolled_back_at, started_at
       FROM "_prisma_migrations" ORDER BY started_at ASC`,
  );
  return rows;
}

/** Sorts the history against the files. A rolled-back row counts for nothing. */
function compare(rows, migrations) {
  const live = rows.filter((row) => !row.rolled_back_at);
  const applied = new Set(live.filter((row) => row.finished_at).map((row) => row.migration_name));
  const failed = live.filter((row) => !row.finished_at);
  const local = new Map(migrations.map((m) => [m.name, m]));
  const newest = migrations.at(-1).name;
  const unknown = [...applied].filter((name) => !local.has(name)).sort();
  return {
    applied: migrations.filter((m) => applied.has(m.name)).map((m) => m.name),
    pending: migrations.filter((m) => !applied.has(m.name) && !failed.some((f) => f.migration_name === m.name)),
    failed,
    // Missing from the middle of this tree's history, against "applied by a
    // newer release", which is what redeploying an older image meets.
    missing: unknown.filter((name) => name <= newest),
    ahead: unknown.filter((name) => name > newest),
    changed: live
      .filter((row) => row.finished_at && local.has(row.migration_name))
      .filter((row) => local.get(row.migration_name).checksum !== row.checksum)
      .map((row) => row.migration_name),
  };
}

/** A database error's text, without what may quote a row. */
function printable(error) {
  const code = error?.code ?? "unknown";
  // Class 22 (data exception) puts the offending value in the message itself.
  return String(code).startsWith("22")
    ? `Database error code: ${code} (the message may quote a row value; read it in _prisma_migrations.logs)`
    : `Database error code: ${code}\nERROR: ${error.message}`;
}

async function applyOne(client, migration, log) {
  log(`Applying migration \`${migration.name}\``);
  const id = randomUUID();
  await client.query(
    `INSERT INTO "_prisma_migrations" (id, checksum, started_at, migration_name) VALUES ($1, $2, $3, $4)`,
    [id, migration.checksum, new Date(), migration.name],
  );
  try {
    for (const query of planQueries(migration.sql)) await client.query(query);
  } catch (error) {
    // Inside the file's own BEGIN the session refuses everything until this,
    // and the failure could not be recorded (Prisma leaves `logs` empty there).
    await client.query("ROLLBACK").catch(() => {});
    const logs = [
      "A migration failed to apply.",
      `Migration name: ${migration.name}`,
      `Database error code: ${error.code ?? "unknown"}`,
      `Database error:\nERROR: ${error.message}${error.detail ? `\nDETAIL: ${error.detail}` : ""}`,
    ].join("\n\n");
    await client.query(`UPDATE "_prisma_migrations" SET logs = $1 WHERE id = $2`, [logs, id]).catch(() => {});
    throw new MigrateError(
      `Migration ${migration.name} failed and is recorded as failed. Nothing after it was applied.\n${printable(error)}`,
    );
  }
  await client.query(`UPDATE "_prisma_migrations" SET applied_steps_count = applied_steps_count + 1 WHERE id = $1`, [id]);
  await client.query(`UPDATE "_prisma_migrations" SET finished_at = $1 WHERE id = $2`, [new Date(), id]);
}

/**
 * Applies every pending migration, as `prisma migrate deploy` does, and returns
 * their names. Throws MigrateError with a printable message when it will not.
 */
export async function migrate({ url, dir = DEFAULT_DIR, log = () => {}, lockTimeoutMs = LOCK_TIMEOUT_MS }) {
  const migrations = readMigrations(dir);
  log(`${migrations.length} migrations found`);
  const { client, schema } = await connect(url);
  try {
    if (schema) await client.query(`SET search_path = ${quoteIdent(schema)}`);
    // Held by this session until it ends.
    await client.query(`SET lock_timeout = ${Number(lockTimeoutMs)}`);
    try {
      await client.query(`SELECT pg_advisory_lock(${LOCK_ID})`);
    } catch (error) {
      if (error.code !== "55P03") throw error;
      throw new MigrateError(
        `Another migration is running: its advisory lock (${LOCK_ID}) was not released within ${lockTimeoutMs} ms. ` +
          "Nothing was applied; run this again once it has finished.",
      );
    }
    await client.query("RESET lock_timeout");

    const tables = await tableNames(client, schema);
    if (!tables.includes("_prisma_migrations")) {
      if (tables.length > 0) {
        throw new MigrateError(
          "The database is not empty and has no _prisma_migrations table (Prisma's P3005). " +
            "Refusing to guess what has already been applied.",
        );
      }
      if (schema) await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
      await client.query(CREATE_TABLE);
    }

    const state = compare(await readRows(client), migrations);
    if (state.failed.length > 0) {
      const names = state.failed.map((r) => `${r.migration_name} (started ${r.started_at.toISOString()})`);
      throw new MigrateError(
        `Failed migrations are recorded in the database, so no new one will be applied (Prisma's P3009): ${names.join(", ")}. ` +
          "Repair the database, then mark the row rolled back (set rolled_back_at) and run this again.",
      );
    }
    // A newer database is fine only when there is nothing left to apply to it.
    const unknown = [...state.missing, ...(state.pending.length > 0 ? state.ahead : [])];
    if (unknown.length > 0) {
      throw new MigrateError(
        `The database has applied migrations that are not in this tree: ${unknown.join(", ")}. Nothing was applied.`,
      );
    }
    if (state.ahead.length > 0) {
      log(`Warning: the database is ahead of this release by ${state.ahead.length} migration(s): ${state.ahead.join(", ")}`);
    }

    for (const migration of state.pending) await applyOne(client, migration, log);
    log(state.pending.length ? "All migrations have been successfully applied." : "No pending migrations to apply.");
    return state.pending.map((m) => m.name);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Reads the history without writing anything, and without the lock. */
export async function status({ url, dir = DEFAULT_DIR }) {
  const migrations = readMigrations(dir);
  const { client, schema } = await connect(url);
  try {
    await client.query("BEGIN READ ONLY");
    if (schema) await client.query(`SET LOCAL search_path = ${quoteIdent(schema)}`);
    const tables = await tableNames(client, schema);
    const state = compare(tables.includes("_prisma_migrations") ? await readRows(client) : [], migrations);
    await client.query("ROLLBACK");
    return {
      applied: state.applied,
      pending: state.pending.map((m) => m.name),
      failed: state.failed.map((r) => r.migration_name),
      missing: [...state.missing, ...state.ahead],
      changed: state.changed,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(argv) {
  const dirFlag = argv.indexOf("--dir");
  const dir = dirFlag === -1 ? DEFAULT_DIR : resolve(argv.splice(dirFlag, 2)[1] ?? "");
  const [command = "deploy", ...rest] = argv;
  if (!["deploy", "status"].includes(command) || rest.length > 0) {
    throw new MigrateError("usage: node scripts/migrate.mjs [deploy|status] [--dir <migrations>]");
  }
  if (!process.env.DATABASE_URL && existsSync(".env")) process.loadEnvFile(".env");
  const url = process.env.DATABASE_URL;
  if (!url) throw new MigrateError("DATABASE_URL is not set.");

  if (command === "deploy") {
    await migrate({ url, dir, log: (line) => console.log(line) });
    return 0;
  }
  const result = await status({ url, dir });
  for (const [label, names] of Object.entries(result)) {
    console.log(`${label}: ${names.length}`);
    for (const name of names) console.log(`  ${name}`);
  }
  // As `prisma migrate status`: non-zero while the database is not up to date.
  return result.pending.length || result.failed.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      // Anything unforeseen is named by code only: its message is not ours.
      console.error(
        error instanceof MigrateError ? `Error: ${error.message}` : `Error: the migration runner failed (${error?.code ?? error?.name}).`,
      );
      process.exitCode = 1;
    },
  );
}
