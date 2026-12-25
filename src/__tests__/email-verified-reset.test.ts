// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * ADR 0020: `User.emailVerifiedAt` confirms ONE address. Any write that sets
 * `email` or `emailHmac` on a User must set `emailVerifiedAt` in the same
 * `data`, or an account keeps a confirmation for an address it never proved
 * and can claim someone else's Guest Donor history.
 *
 * A cheap textual guard: it scans every non-test file under src/ for
 * `user.update` / `user.updateMany` / `user.upsert` calls and fails when the
 * call's argument writes `email` or `emailHmac` without `emailVerifiedAt`.
 * `user.create` is out of scope (a new User is born unverified).
 *
 * The Drizzle equivalent (drizzle-migration 05) is `updateWithContact(exec,
 * 'user', where, values)`, and its `Returning` form: a bare `.update(user)`
 * is already refused by src/db/contact-writes.test.ts.
 */

/** Files allowed to write the address without resetting verification, with the reason. */
const ALLOWLIST: Record<string, string> = {};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** The balanced bracketed text starting at the opening bracket at `open`. */
function balanced(source: string, open: number, up: string, down: string): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === up) depth++;
    else if (source[i] === down && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

function offendingCalls(source: string): string[] {
  const calls = [...source.matchAll(/\buser\s*\.\s*(?:update|updateMany|upsert)\s*\(/g)];
  return calls
    .map((match) => balanced(source, match.index! + match[0].length - 1, '(', ')'))
    .filter((arg) => /\b(?:email|emailHmac)\s*:/.test(dataOf(arg)) && !/\bemailVerifiedAt\b/.test(arg));
}

/** Only the `data`/`update`/`create` payloads: a `where: { email: ... }` is a read, not a write. */
function dataOf(arg: string): string {
  return [...arg.matchAll(/\b(?:data|update|create)\s*:\s*\{/g)]
    .map((m) => balanced(arg, m.index! + m[0].length - 1, '{', '}'))
    .join('\n');
}

const DRIZZLE_USER_UPDATE = /\bupdateWithContact(?:Returning)?\s*\(/g;

/** Every repository update of the user table in a source, as the text of its arguments. */
function userRepositoryUpdates(source: string): string[] {
  return [...source.matchAll(DRIZZLE_USER_UPDATE)]
    .map((match) => balanced(source, match.index! + match[0].length - 1, '(', ')'))
    .filter((arg) => /^\(\s*[\w.]+\s*,\s*['"]user['"]/.test(arg));
}

/** The arguments of a call's bracketed text, split at the commas that are not nested. */
function splitArgs(call: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 1;
  for (let i = 1; i < call.length - 1; i++) {
    if ('([{'.includes(call[i])) depth++;
    else if (')]}'.includes(call[i])) depth--;
    else if (call[i] === ',' && depth === 0) {
      args.push(call.slice(start, i));
      start = i + 1;
    }
  }
  return [...args, call.slice(start, -1)];
}

/** Only the `values` argument (the fourth) is a write; the where and the returned columns are reads. */
function offendingRepositoryUpdates(source: string): string[] {
  return userRepositoryUpdates(source).filter((call) => {
    const values = splitArgs(call)[3] ?? '';
    return /(?<![.\w])(?:email|emailHmac)\s*[:,}]/.test(values) && !/(?<![.\w])emailVerifiedAt\s*[:,}]/.test(values);
  });
}

describe('ADR 0020: a write that changes a User email resets emailVerifiedAt', () => {
  it('no user.update in src/ writes email or emailHmac without emailVerifiedAt', () => {
    const offenders = sourceFiles('src')
      .filter((file) => !(file.replace(/\\/g, '/') in ALLOWLIST))
      .filter((file) => offendingCalls(readFileSync(file, 'utf8')).length > 0);
    expect(offenders).toEqual([]);
  });

  it('no repository update of a User in src/ writes email without emailVerifiedAt', () => {
    const sources = sourceFiles('src').map((file) => ({ file, source: readFileSync(file, 'utf8') }));
    // It looks at something: sign-in, confirmation, profile and avatar write a User this way.
    expect(sources.flatMap(({ source }) => userRepositoryUpdates(source)).length).toBeGreaterThanOrEqual(4);
    expect(sources.filter(({ source }) => offendingRepositoryUpdates(source).length > 0).map(({ file }) => file)).toEqual([]);
  });

  describe('the scanner itself', () => {
    it.each([
      `await updateWithContact(db, 'user', eq(userTable.id, id), { email: next })`,
      `await updateWithContactReturning(tx, "user", eq(userTable.id, id), { email }, { id: userTable.id })`,
      `updateWithContact(exec, 'user', where, {\n  name,\n  emailHmac: h,\n})`,
      `updateWithContact(db, 'user', w, { email: body.email })`,
      `updateWithContact(db, 'user', w, { emailHmac: sealed.emailHmac })`,
      `updateWithContact(db, 'user', isNull(userTable.emailVerifiedAt), { email: next })`,
    ])('flags the repository write %s', (source) => {
      expect(offendingRepositoryUpdates(source)).toHaveLength(1);
    });

    it('accepts a repository write that resets emailVerifiedAt, or only filters on the address', () => {
      expect(offendingRepositoryUpdates(`updateWithContact(db, 'user', w, { email: next, emailVerifiedAt: null })`)).toEqual([]);
      expect(
        offendingRepositoryUpdates(`updateWithContact(db, 'user', eq(userTable.emailHmac, h), { name }, { emailHmac: userTable.emailHmac })`),
      ).toEqual([]);
      expect(offendingRepositoryUpdates(`updateWithContact(db, 'donation', w, { email })`)).toEqual([]);
    });

    it('flags a write of email that leaves emailVerifiedAt alone', () => {
      expect(offendingCalls(`await prisma.user.update({ where: { id }, data: { email: next } })`)).toHaveLength(1);
      expect(offendingCalls(`await tx.user.updateMany({ where: { id }, data: { emailHmac: h } })`)).toHaveLength(1);
    });

    it('accepts a write that resets emailVerifiedAt alongside', () => {
      expect(
        offendingCalls(`await prisma.user.update({ where: { id }, data: { email: next, emailVerifiedAt: null } })`),
      ).toHaveLength(0);
    });

    it('does not mistake a where on email, or an unrelated write, for a change of address', () => {
      expect(offendingCalls(`await prisma.user.update({ where: { emailHmac: h }, data: { name: 'x' } })`)).toHaveLength(0);
      expect(offendingCalls(`await prisma.user.update({ where: { id }, data: { emailVerifiedAt: now } })`)).toHaveLength(0);
    });
  });
});
