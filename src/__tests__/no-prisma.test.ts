// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Nothing imports Prisma again (ADR 0029, drizzle-migration 09): data access
 * is Drizzle's, and the Prisma packages are gone. `prisma/migrations` stays,
 * as SQL read from disk, not as an import.
 */
const PRISMA_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*(?:\/\*[^*]*\*\/\s*)?|\brequire(?:\.resolve)?\s*\(\s*|\b(?:mock|doMock|importActual|importOriginal)(?:<[^>]*>)?\(\s*)(['"`])(?:@prisma\/[^'"`]*|@auth\/prisma-adapter|(?:@\/|(?:\.\.?\/)+(?:src\/)?)(?:generated\/prisma(?:\/[^'"`]*)?|lib\/prisma(?:\.[cm]?[jt]s)?)|(?:\.\.?\/)+prisma(?:\.[cm]?[jt]s)?)\1/g;

const prismaImports = (source: string) => [...source.matchAll(PRISMA_IMPORT)].map((match) => match[0]);

/** The package names, or `package-lock.json` paths, that are Prisma's. */
const PRISMA_PACKAGE = /(?:^|node_modules\/)(?:prisma|@prisma\/[^/]+|@auth\/prisma-adapter)$/;

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

function codeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return full === join('src', 'generated') ? [] : codeFiles(full);
    return /\.[cm]?[jt]sx?$/.test(entry) ? [full] : [];
  });
}

describe('Prisma stays gone', () => {
  it('knows an import of it in every form', () => {
    // Joined here, so this file does not trip itself.
    const specifiers = ['@/generated/prisma/client', '@prisma/client', '@/lib/prisma', '@auth/prisma-adapter', '../../src/generated/prisma/client', '../lib/prisma', './prisma'];
    for (const specifier of specifiers) {
      for (const before of ['import x from ', 'export * from ', 'await import(', 'require(', 'vi.mock(', 'vi.doMock(', 'import ']) {
        expect(prismaImports(`${before}'${specifier}'`), `${before}${specifier}`).toHaveLength(1);
      }
    }
    expect(prismaImports("readdirSync('prisma/migrations'); import x from '@/db/enums';")).toEqual([]);
  });

  it('knows the relative, extended and resolved forms', () => {
    for (const code of [
      "import { prisma } from '../prisma'",
      "vi.mock('../../prisma')",
      "await import('../../../prisma.js')",
      "import x from '@/lib/prisma.js'",
      "import x from '../lib/prisma.ts'",
      "require.resolve('@prisma/client')",
      "await import(\n  '@prisma/client'\n)",
      "await import(/* webpackIgnore: true */ '@prisma/client')",
      'await import(`@prisma/${name}`)',
    ]) {
      expect(prismaImports(code), code).toHaveLength(1);
    }
    // The directory beside src/ keeps its seed and migrations.
    expect(prismaImports("import seed from '../../prisma/seed'; join('..', 'prisma')")).toEqual([]);
  });

  it('is in neither package.json nor package-lock.json', () => {
    for (const name of ['prisma', '@prisma/client', 'node_modules/@prisma/engines', 'node_modules/x/node_modules/prisma']) {
      expect(name).toMatch(PRISMA_PACKAGE);
    }
    expect('@auth/drizzle-adapter').not.toMatch(PRISMA_PACKAGE);

    const manifest = readJson('package.json');
    expect(manifest.prisma).toBeUndefined();
    const declared = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'].flatMap(
      (section) => Object.keys(manifest[section] ?? {}),
    );
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((name) => PRISMA_PACKAGE.test(name))).toEqual([]);
    const installed = Object.keys(readJson('package-lock.json').packages);
    expect(installed.length).toBeGreaterThan(1);
    expect(installed.filter((name) => PRISMA_PACKAGE.test(name))).toEqual([]);
  });

  it('is imported by nothing in src/, tests/, the seed or scripts/', () => {
    const files = [...codeFiles('src'), ...codeFiles('tests'), ...codeFiles('scripts'), join('prisma', 'seed.ts')];
    const found = files
      .filter((file) => file !== join('src', '__tests__', 'no-prisma.test.ts'))
      .flatMap((file) => prismaImports(readFileSync(file, 'utf8')).map((hit) => `${file}: ${hit}`));
    expect(found).toEqual([]);
  });
});
