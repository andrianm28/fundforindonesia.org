import { describe, it, expect } from 'vitest';
import ts from 'typescript';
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
function runtimeImports(source: string): string[] {
  // Parsed, not matched by a pattern: comments and strings cannot hide an import.
  const parsed = ts.createSourceFile('module.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const specifiers: string[] = [];
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    let typeOnly: boolean;
    if (ts.isExportDeclaration(statement)) {
      typeOnly = statement.isTypeOnly;
    } else {
      const clause = statement.importClause;
      const names = clause?.namedBindings;
      typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (!clause.name && names !== undefined && ts.isNamedImports(names) && names.elements.length > 0 && names.elements.every((e) => e.isTypeOnly)));
    }
    if (!typeOnly) specifiers.push(statement.moduleSpecifier.text);
  }
  for (const [, specifier] of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specifiers.push(specifier);
  return specifiers;
}

function isClientComponent(source: string): boolean {
  const first = ts.createSourceFile('module.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX).statements[0];
  return first !== undefined && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === 'use client';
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
  const clientComponents = files.filter((file) => isClientComponent(readFileSync(file, 'utf8')));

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
    expect(runtimeImports("import {\n  a,// the form's rule; see below\n  b,\n} from './a';")).toEqual(['./a']);
    expect(runtimeImports("const accept = 'image/*';\nimport a from './a'; /* x */")).toEqual(['./a']);
    expect(runtimeImports("import {\n  type A,\n  b,\n} from './c';\nimport d from './d';\nexport * from './e';\nimport './f';")).toEqual([
      './c',
      './d',
      './e',
      './f',
    ]);
  });
});
