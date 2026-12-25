import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

/**
 * No client component reaches the Drizzle schema or client (drizzle-migration
 * 03). Prisma's rules were plain objects behind type-only imports, so a client
 * component could take a constant from a server module at no cost. A Drizzle
 * rule imports the tables, and Next then ships every table and column of the
 * database to the browser, half a megabyte of it, without an error anywhere.
 * A constant both sides need goes in a module of its own.
 */
const DATABASE_MODULES = new Set(['src/db/schema.ts', 'src/db/relations.ts', 'src/db/index.ts', 'src/db/pool.ts']);

function applicationFiles(dir = 'src'): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return full === join('src', 'generated') ? [] : applicationFiles(full);
    return /\.tsx?$/.test(full) && !/\.test\.tsx?$/.test(full) ? [full] : [];
  });
}

function resolveImport(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/')
    ? join('src', specifier.slice(2))
    : specifier.startsWith('.')
      ? normalize(join(dirname(from), specifier))
      : null;
  if (base === null) return null;
  return ['.ts', '.tsx', '/index.ts', '/index.tsx', ''].map((end) => base + end).find((path) => existsSync(path) && statSync(path).isFile()) ?? null;
}

/** The modules a source brings in at run time: `import type`, and an import of only `type` names, bring in none. */
function runtimeImports(text: string): string[] {
  const source = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const statements = source.matchAll(/^\s*(?:import|export)\s+(?:([^;'"]*?)\s+from\s+)?['"]([^'"]+)['"]/gm);
  const dynamic = source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g);
  const isTypeOnly = (clause: string) => {
    if (/^type\b/.test(clause)) return true;
    const names = /^\{([\s\S]*)\}$/.exec(clause.trim())?.[1];
    if (names === undefined) return false;
    return names.split(',').map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith('type '));
  };
  return [
    ...[...statements].filter(([, clause]) => !(clause && isTypeOnly(clause))).map(([, , specifier]) => specifier),
    ...[...dynamic].map(([, specifier]) => specifier),
  ];
}

const files = applicationFiles();
const imports = new Map(
  files.map((file) => [
    file,
    runtimeImports(readFileSync(file, 'utf8')).flatMap((specifier) => resolveImport(file, specifier) ?? []),
  ]),
);

/** The shortest chain of imports from `file` to a database module, or null. */
function pathToDatabase(file: string): string[] | null {
  const seen = new Set([file]);
  const queue = [[file]];
  for (let path = queue.shift(); path; path = queue.shift()) {
    const last = path[path.length - 1];
    if (DATABASE_MODULES.has(last)) return path;
    for (const next of imports.get(last) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return null;
}

describe('the browser bundle carries no database schema', () => {
  const clientComponents = files.filter((file) => /^(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*['"]use client['"]/.test(readFileSync(file, 'utf8')));

  it('no client component imports a database module, directly or through another', () => {
    expect(clientComponents.length).toBeGreaterThan(50);
    expect(clientComponents.flatMap((file) => pathToDatabase(file)?.join(' > ') ?? [])).toEqual([]);
  });

  it('the scan follows imports: a server page is seen to reach the schema', () => {
    expect(pathToDatabase('src/app/page.tsx')).not.toBeNull();
    expect(pathToDatabase('src/lib/money/counted-payment.ts')).toEqual(['src/lib/money/counted-payment.ts', 'src/db/schema.ts']);
  });

  it('tells a run-time import from a type-only one', () => {
    expect(runtimeImports("import type { A } from './a';\nimport { type B } from './b';")).toEqual([]);
    expect(runtimeImports("import {\n  // the form's rule; see below\n  a,\n} from './a';")).toEqual(['./a']);
    expect(runtimeImports("import {\n  type A,\n  b,\n} from './c';\nimport d from './d';\nexport * from './e';\nimport './f';")).toEqual([
      './c',
      './d',
      './e',
      './f',
    ]);
  });
});
