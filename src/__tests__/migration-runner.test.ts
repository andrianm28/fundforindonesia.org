// @vitest-environment node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect as tcp, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  connectionSettings,
  CREATE_TABLE,
  LOCK_ID,
  migrate,
  MigrateError,
  planQueries,
  readMigrations,
  status,
} from '../../scripts/migrate.mjs';
import recording from '../../tests/support/prisma-migrate-recording.json';

/**
 * scripts/migrate.mjs, which replaces `prisma migrate deploy` (ADR 0029,
 * drizzle-migration ticket 09). What Prisma does is recorded in
 * tests/support/prisma-migrate-recording.json, so these still prove the same
 * once Prisma is gone; the block that runs the CLI itself goes with it.
 */

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const PRISMA = resolve('node_modules/.bin/prisma');
const run = promisify(execFile);
const recorded: Record<string, { checksum: string; queries: number }> = recording.migrations;
const names = Object.keys(recorded).sort();

describe('how a migration file is sent', () => {
  it('has, for every recorded migration, the file Prisma applied and the number of queries it sent', () => {
    const local = new Map(readMigrations().map((m) => [m.name, m]));
    for (const name of names) {
      const migration = local.get(name);
      expect({ name, checksum: migration?.checksum, queries: planQueries(migration!.sql).length }).toEqual({
        name,
        ...recorded[name],
      });
    }
  });

  it('creates the history table with the statement Prisma sends', () => {
    expect(CREATE_TABLE).toBe(recording.createTable);
  });

  it('splits at top-level semicolons only, keeping the comments before each statement', () => {
    const pieces = [
      "-- a; comment\nCREATE TABLE t (a text DEFAULT 'x;''y');",
      "\n/* b; /* nested; */ */\nINSERT INTO t VALUES (E'it\\';s');",
      '\nCREATE TABLE "q;t" (i int);',
      "\nCREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql;",
    ];
    expect(planQueries(`${pieces.join('')}\n-- the end;\n`)).toEqual(pieces);
  });

  it('sends a file with a DO block whole, as Prisma does', () => {
    const sql = 'CREATE TABLE t (i int);\n-- x\nDO $$ BEGIN NULL; END $$;\n';
    expect(planQueries(sql)).toEqual([sql]);
    // Not for the word in a comment or a string.
    expect(planQueries("-- DO this;\nSELECT 'DO';\nSELECT 2;")).toHaveLength(2);
  });
});

describe('what Prisma sends for files at the edge of the splitter (probed on 7.10.1)', () => {
  it('ends a line comment at a carriage return as well as a newline', () => {
    const sql = '-- note\rCREATE TABLE a (i int);\rCREATE TABLE b (i int);';
    expect(planQueries(sql)).toEqual(['-- note\rCREATE TABLE a (i int);', '\rCREATE TABLE b (i int);']);
    expect(planQueries('CREATE TABLE a (i int);\n-- x\rCREATE TABLE b (i int);')).toHaveLength(2);
  });

  it('reads a dollar quote whose tag has non-ASCII letters', () => {
    const pieces = ['CREATE FUNCTION f() RETURNS int AS $é$ SELECT 1; $é$ LANGUAGE sql;', '\nSELECT 2;'];
    expect(planQueries(pieces.join(''))).toEqual(pieces);
    // A "$" inside a non-ASCII identifier opens nothing.
    expect(planQueries('SELECT 1 AS é$a$;\nSELECT 2;')).toHaveLength(2);
  });

  it.each([
    ['comment', 'CREATE TABLE a (i int);\n/* oops'],
    ['nested comment', 'CREATE TABLE a (i int);\n/* /* */ oops'],
    ['string', "CREATE TABLE a (i int);\n'oops"],
    ['quoted identifier', 'CREATE TABLE a (i int);\n"oops'],
    ['dollar quote', 'CREATE TABLE a (i int);\n$x$ oops;'],
  ])('sends a file with an unterminated %s whole', (_, sql) => {
    expect(planQueries(sql)).toEqual([sql]);
  });

  it.each([
    'CREATE RULE r AS ON INSERT TO a DO (INSERT INTO b VALUES (1); INSERT INTO b VALUES (2));',
    'CREATE OR REPLACE RULE r AS ON INSERT TO a DO ALSO NOTHING;',
  ])('sends a file with a rule whole', (rule) => {
    const sql = `CREATE TABLE a (i int);\nCREATE TABLE b (i int);\n-- x\n${rule}`;
    expect(planQueries(sql)).toEqual([sql]);
  });
});

describe('the URL', () => {
  const url = (query: string) => connectionSettings(`postgresql://localhost:5432/db${query}`);

  it('reads Prisma\'s ?schema= and treats a missing sslmode as "prefer" without a certificate check', () => {
    expect(url('?schema=public')).toMatchObject({ schema: 'public', sslmode: 'prefer', ssl: { rejectUnauthorized: false } });
    expect(url('?sslmode=disable&schema=x')).toEqual({
      schema: 'x',
      sslmode: 'disable',
      ssl: false,
      connectionString: 'postgresql://localhost:5432/db?schema=x',
    });
    expect(url('?sslmode=require').ssl).toEqual({ rejectUnauthorized: false });
    expect(url('?sslmode=verify-full').ssl).toEqual({ rejectUnauthorized: true });
    expect(url('?sslmode=require&sslaccept=strict').ssl).toEqual({ rejectUnauthorized: true });
    // Neither SSL parameter is left for `pg` to act on, in either order.
    for (const query of ['?sslmode=require&sslaccept=strict', '?sslaccept=strict&sslmode=require']) {
      expect(url(query).connectionString).toBe('postgresql://localhost:5432/db');
    }
    expect(url('?schema=x&sslmode=require&a=1').connectionString).toBe('postgresql://localhost:5432/db?schema=x&a=1');
  });
});

describe.skipIf(!DATABASE_URL)('the migration runner on a real database', () => {
  if (!DATABASE_URL) {
    console.warn('[migration runner] TEST_DATABASE_URL is not set: these tests are being SKIPPED, not passing.');
  }

  const databases: string[] = [];
  const clients: Client[] = [];
  const directories: string[] = [];

  function urlFor(database: string, query = ''): string {
    const [base] = DATABASE_URL!.split('?');
    return `${base.substring(0, base.lastIndexOf('/') + 1)}${database}${query}`;
  }

  async function admin(sql: string) {
    const client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    await client.query(sql);
    await client.end();
  }

  async function database() {
    const name = `runner_${process.pid}_${databases.length}`;
    await admin(`CREATE DATABASE "${name}"`);
    databases.push(name);
    const client = new Client({ connectionString: urlFor(name) });
    await client.connect();
    clients.push(client);
    const rows = async (sql: string) => (await client.query(sql)).rows;
    return { url: urlFor(name), name, client, rows };
  }

  /** A migrations directory holding these files, in the order given by name. */
  function directory(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'runner-'));
    directories.push(dir);
    for (const [name, sql] of Object.entries(files)) add(dir, name, sql);
    return dir;
  }
  function add(dir: string, name: string, sql: string) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'migration.sql'), sql);
  }

  const history = `SELECT migration_name, checksum, applied_steps_count, logs, rolled_back_at,
                          finished_at IS NOT NULL AS finished
                     FROM _prisma_migrations ORDER BY migration_name, started_at`;
  const catalog = `
    SELECT format('%s.%s %s %s %s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                  pg_get_expr(d.adbin, d.adrelid)) AS line
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT format('%s %s', conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT format('%s %s', t.typname, e.enumlabel || e.enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    UNION ALL SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
    UNION ALL SELECT pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prolang <> 13 AND probin IS NULL
    ORDER BY line`;

  const expectedHistory = names.map((name) => ({
    migration_name: name,
    checksum: recorded[name].checksum,
    applied_steps_count: 1,
    logs: null,
    rolled_back_at: null,
    finished: true,
  }));

  afterAll(async () => {
    for (const client of clients) await client.end().catch(() => {});
    for (const name of databases) await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    for (const dir of directories) rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it('migrates an empty database and records it as Prisma does, then has nothing to do', async () => {
    const db = await database();
    const dir = directory({});
    for (const name of names) cpSync(join('prisma/migrations', name), join(dir, name), { recursive: true });

    expect(await migrate({ url: db.url, dir })).toEqual(names);
    expect(await db.rows(history)).toEqual(expectedHistory);
    const ids = await db.rows('SELECT id FROM _prisma_migrations');
    for (const { id } of ids) expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(await migrate({ url: db.url, dir })).toEqual([]);
    expect(await status({ url: db.url, dir })).toEqual({ applied: names, pending: [], failed: [], missing: [], changed: [] });
  }, 180_000);

  it.skipIf(!existsSync(PRISMA))(
    'and the Prisma CLI read each other\'s databases as up to date, with the same schema and history',
    async () => {
      const [ours, theirs] = [await database(), await database()];
      const prisma = (command: string, url: string) =>
        run(PRISMA, ['migrate', command], { env: { ...process.env, DATABASE_URL: url } });

      await migrate({ url: ours.url });
      await prisma('deploy', theirs.url);

      expect(await ours.rows(catalog)).toEqual(await theirs.rows(catalog));
      expect(await ours.rows(history)).toEqual(await theirs.rows(history));
      expect(await migrate({ url: theirs.url })).toEqual([]);
      expect((await prisma('deploy', ours.url)).stdout).toContain('No pending migrations to apply.');
      expect((await prisma('status', ours.url)).stdout).toContain('Database schema is up to date!');
    },
    300_000,
  );

  it('completes a database that is on the first migrations only', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    await migrate({ url: db.url, dir });
    add(dir, '2_b', 'CREATE TABLE b (i int);');
    add(dir, '3_c', 'ALTER TABLE b ADD COLUMN j int;');

    expect((await status({ url: db.url, dir })).pending).toEqual(['2_b', '3_c']);
    expect(await migrate({ url: db.url, dir })).toEqual(['2_b', '3_c']);
  });

  it('records a failure with its logs, keeps earlier statements, refuses a retry until it is rolled back', async () => {
    const db = await database();
    const dir = directory({
      '1_a': 'CREATE TABLE a (i int);',
      '2_b': 'CREATE TABLE b (i int);\nINSERT INTO nope VALUES (1);\nCREATE TABLE never (i int);',
      '3_c': 'CREATE TABLE c (i int);',
    });

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/Migration 2_b failed[\s\S]*42P01[\s\S]*nope/);
    const tables = "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1";
    expect((await db.rows(tables)).map((r) => r.tablename)).toEqual(['_prisma_migrations', 'a', 'b']);
    const [, failed] = await db.rows(history);
    expect(failed).toMatchObject({ migration_name: '2_b', finished: false, applied_steps_count: 0, rolled_back_at: null });
    expect(failed.logs).toContain('relation "nope" does not exist');
    expect((await status({ url: db.url, dir })).failed).toEqual(['2_b']);

    add(dir, '2_b', 'CREATE TABLE b2 (i int);');
    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/P3009.*2_b/);
    expect((await db.rows(history)).length).toBe(2);

    await db.client.query('UPDATE _prisma_migrations SET rolled_back_at = now() WHERE finished_at IS NULL');
    expect(await migrate({ url: db.url, dir })).toEqual(['2_b', '3_c']);
  });

  it("rolls back a failure inside the file's own transaction and still records why", async () => {
    const db = await database();
    const dir = directory({ '1_a': 'BEGIN;\nCREATE TABLE a (i int);\nSELECT * FROM nope;\nCOMMIT;' });

    await expect(migrate({ url: db.url, dir })).rejects.toBeInstanceOf(MigrateError);
    expect(await db.rows("SELECT to_regclass('a') AS a")).toEqual([{ a: null }]);
    expect((await db.rows(history))[0].logs).toContain('nope');
  });

  it.each([
    ['BEGIN without COMMIT', 'BEGIN;\nCREATE TABLE a (i int);'],
    ['COMMIT AND CHAIN', 'BEGIN;\nCREATE TABLE a (i int);\nROLLBACK AND CHAIN;'],
  ])('fails a file that leaves a transaction open (%s), stores that, and applies nothing later', async (_, sql) => {
    const db = await database();
    const dir = directory({ '1_a': sql, '2_b': 'CREATE TABLE b (i int);' });

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/Migration 1_a failed[\s\S]*transaction open/);
    expect(await db.rows("SELECT to_regclass('a') AS a, to_regclass('b') AS b")).toEqual([{ a: null, b: null }]);
    const rows = await db.rows(history);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ migration_name: '1_a', finished: false, applied_steps_count: 0 });
    expect(rows[0].logs).toContain('transaction open');
    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/P3009.*1_a/);
  });

  it('fails a file that ends in an unterminated comment, applying none of it', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);\n/* oops' });

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/42601[\s\S]*unterminated/);
    expect(await db.rows("SELECT to_regclass('a') AS a")).toEqual([{ a: null }]);
    expect((await db.rows(history))[0]).toMatchObject({ finished: false });
  });

  it('applies a DO file in one transaction, and others statement by statement', async () => {
    const db = await database();
    const dir = directory({
      '1_a': "CREATE TYPE e AS ENUM ('a');\nCREATE TABLE t (i int, v e);",
      // Both would fail inside one transaction.
      '2_b': "ALTER TYPE e ADD VALUE 'b';\nINSERT INTO t VALUES (1, 'b');\nCREATE INDEX CONCURRENTLY t_i ON t (i);",
      '3_c': 'CREATE TABLE u (i int);\nDO $$ BEGIN RAISE EXCEPTION \'stop\'; END $$;',
    });

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/Migration 3_c failed[\s\S]*stop/);
    expect(await db.rows("SELECT v, to_regclass('t_i') IS NOT NULL AS indexed, to_regclass('u') AS u FROM t")).toEqual([
      { v: 'b', indexed: true, u: null },
    ]);
  });

  it('does not print a row value a failure quotes, but keeps it in the logs', async () => {
    const db = await database();
    const value = `value-${randomUUID()}`;
    const dir = directory({ '1_a': `CREATE TABLE t (s text);\nINSERT INTO t VALUES ('${value}');\nSELECT s::int FROM t;` });

    const error: Error = await migrate({ url: db.url, dir }).then(
      () => new Error('applied'),
      (e) => e,
    );
    expect(error.message).toContain('22P02');
    expect(error.message).not.toContain(value);
    expect((await db.rows(history))[0].logs).toContain(value);
  });

  it('lets two runners at once apply each migration once', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'SELECT pg_sleep(0.5);\nCREATE TABLE a (i int);', '2_b': 'CREATE TABLE b (i int);' });

    const applied = await Promise.all([migrate({ url: db.url, dir }), migrate({ url: db.url, dir })]);
    expect(applied.map((a) => a.length).sort()).toEqual([0, 2]);
    expect((await db.rows(history)).length).toBe(2);
  });

  it("gives up, saying why, while Prisma's advisory lock is held, and applies nothing", async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    await db.client.query(`SELECT pg_advisory_lock(${LOCK_ID})`);

    await expect(migrate({ url: db.url, dir, lockTimeoutMs: 200 })).rejects.toThrow(/Another migration is running/);
    expect(await db.rows("SELECT to_regclass('_prisma_migrations') AS t")).toEqual([{ t: null }]);
    expect(LOCK_ID).toBe(72707369);
  });

  it('refuses to apply onto a database holding a migration that is gone from the tree', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);', '2_b': 'CREATE TABLE b (i int);' });
    await migrate({ url: db.url, dir });
    rmSync(join(dir, '1_a'), { recursive: true });
    add(dir, '3_c', 'CREATE TABLE c (i int);');

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/not in this tree: 1_a/);
    expect(await db.rows("SELECT to_regclass('c') AS c")).toEqual([{ c: null }]);
    expect((await status({ url: db.url, dir })).missing).toEqual(['1_a']);
  });

  // A rollback must not be blocked: Prisma lets both pass with nothing pending.
  it('warns, unmistakably, about applied migrations this tree lacks when nothing is pending', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);', '2_b': 'CREATE TABLE b (i int);', '3_c': 'CREATE TABLE c (i int);' });
    await migrate({ url: db.url, dir });
    rmSync(join(dir, '1_a'), { recursive: true });
    rmSync(join(dir, '3_c'), { recursive: true });
    const lines: string[] = [];

    expect(await migrate({ url: db.url, dir, log: (line) => lines.push(line) })).toEqual([]);
    const output = lines.join('\n');
    expect(output).toContain('!!! WARNING: THE DATABASE HAS 2 APPLIED MIGRATION(S) THAT THIS RELEASE DOES NOT HAVE !!!');
    expect(output).toContain('!!!   1_a\n!!!   3_c');
  });

  it('redeploys an older release onto a newer database, but never applies onto a history it does not know', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);', '3_c': 'CREATE TABLE c (i int);' });
    await migrate({ url: db.url, dir });
    rmSync(join(dir, '3_c'), { recursive: true });
    const lines: string[] = [];

    expect(await migrate({ url: db.url, dir, log: (line) => lines.push(line) })).toEqual([]);
    expect(lines.join('\n')).toContain('THE DATABASE HAS 1 APPLIED MIGRATION(S)');

    add(dir, '2_b', 'CREATE TABLE b (i int);');
    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/not in this tree: 3_c/);
  });

  it('ignores an edited applied migration, as migrate deploy does, and names it in status', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    await migrate({ url: db.url, dir });
    add(dir, '1_a', 'CREATE TABLE a (i int); -- edited');

    expect(await migrate({ url: db.url, dir })).toEqual([]);
    expect((await status({ url: db.url, dir })).changed).toEqual(['1_a']);
  });

  it('refuses a database with tables and no history (P3005), writing nothing', async () => {
    const db = await database();
    await db.client.query('CREATE TABLE already (i int)');
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });

    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/P3005/);
    expect((await status({ url: db.url, dir })).pending).toEqual(['1_a']);
    expect(await db.rows("SELECT to_regclass('_prisma_migrations') AS t")).toEqual([{ t: null }]);
  });

  it('refuses an empty directory and a migration without its file', async () => {
    const db = await database();
    await expect(migrate({ url: db.url, dir: directory({}) })).rejects.toThrow(/No migrations found/);
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    mkdirSync(join(dir, '2_b'));
    await expect(migrate({ url: db.url, dir })).rejects.toThrow(/2_b has no migration.sql/);
    expect(readdirSync(dir)).toHaveLength(2);
  });

  // Production's Postgres has no SSL: "prefer" must fall back, "require" must not.
  it('connects without SSL to a server that has none, unless SSL is required', async () => {
    const db = await database();
    const target = new URL(db.url);
    const [host, port] = [target.hostname, Number(target.port || 5432)];
    const server = createServer((socket) => {
      socket.once('data', (first: Buffer) => {
        const upstream = tcp(port, host);
        // Answer the SSLRequest as such a server does; pass everything else on.
        if (first.readInt32BE(4) === 80877103) socket.write('N');
        else upstream.write(first);
        socket.pipe(upstream).pipe(socket);
        upstream.on('error', () => socket.destroy());
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    target.hostname = '127.0.0.1';
    target.port = String((server.address() as AddressInfo).port);
    try {
      const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
      await expect(migrate({ url: `${target}?sslmode=require`, dir })).rejects.toThrow(/Could not connect/);
      expect(await migrate({ url: target.toString(), dir })).toEqual(['1_a']);
    } finally {
      server.close();
    }
  });

  it('works in the schema the URL names, creating it', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    await migrate({ url: `${db.url}?schema=other`, dir });

    expect(await db.rows("SELECT schemaname FROM pg_tables WHERE tablename IN ('a', '_prisma_migrations')")).toEqual([
      { schemaname: 'other' },
      { schemaname: 'other' },
    ]);
  });

  // Without ?schema= the tables go where the connection's search_path says.
  it('finds its own history again when the connection is not on the public schema', async () => {
    const db = await database();
    await db.client.query('CREATE SCHEMA other');
    await db.client.query(`ALTER DATABASE "${db.name}" SET search_path = other`);
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });

    expect(await migrate({ url: db.url, dir })).toEqual(['1_a']);
    expect(await migrate({ url: db.url, dir })).toEqual([]);
    expect(await status({ url: db.url, dir })).toMatchObject({ applied: ['1_a'], pending: [] });
    expect(await db.rows("SELECT schemaname FROM pg_tables WHERE tablename IN ('a', '_prisma_migrations')")).toEqual([
      { schemaname: 'other' },
      { schemaname: 'other' },
    ]);
  });

  // An empty schema earlier on the search_path must not read as an empty database.
  it('keeps to the schema that holds the history when another comes first on the search_path', async () => {
    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    await migrate({ url: db.url, dir });
    await db.client.query('CREATE SCHEMA first');
    await db.client.query(`ALTER DATABASE "${db.name}" SET search_path = first, public`);
    add(dir, '2_b', 'CREATE TABLE b (i int);');

    expect(await migrate({ url: db.url, dir })).toEqual(['2_b']);
    expect(await db.rows("SELECT schemaname FROM pg_tables WHERE tablename = 'b'")).toEqual([{ schemaname: 'public' }]);
  });

  it('as a command, exits non-zero without printing the URL or the password', async () => {
    const password = randomUUID();
    const url = new URL(DATABASE_URL!);
    url.password = password;
    const cli = (args: string[], value: string) =>
      run(process.execPath, ['scripts/migrate.mjs', ...args], { env: { ...process.env, DATABASE_URL: value } }).then(
        ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
        (e) => ({ code: e.code as number, output: `${e.stdout}${e.stderr}` }),
      );

    for (const value of [url.toString(), `not a url ${password}`]) {
      const result = await cli([], value);
      expect(result.code).toBe(1);
      expect(result.output).toContain('Could not connect to the database');
      expect(result.output).not.toContain(password);
    }

    const db = await database();
    const dir = directory({ '1_a': 'CREATE TABLE a (i int);' });
    expect(await cli(['status', '--dir', dir], db.url)).toEqual({
      code: 1,
      output: 'applied: 0\npending: 1\n  1_a\nfailed: 0\nmissing: 0\nchanged: 0\n',
    });
    expect((await cli(['deploy', '--dir', dir], db.url)).output).toContain('All migrations have been successfully applied.');
    expect((await cli(['status', '--dir', dir], db.url)).code).toBe(0);
  }, 60_000);
});
