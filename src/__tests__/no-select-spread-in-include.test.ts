// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static guard for the bug of PR #171 (4e55f3b) in its Drizzle form: a
 * `...SELECT_*` spread (a bag of scalar names, see src/lib/contact-fields.ts)
 * placed directly in a relational query's `with: { ... }`, which takes
 * relations, not columns, so the query fails when it runs -- and a mocked
 * database never sees it. A spread is fine inside a `columns: { ... }`,
 * including one nested in a `with`.
 *
 * Text based, no TypeScript parser: comments and string literals are blanked,
 * then braces are tracked on a stack, each frame labelled with the `key:` that
 * opened it. A `...SELECT_` is a violation when the innermost open frame is
 * labelled `with`.
 */

function findSelectSpreadInWith(source: string): number[] {
  const text = blank(source);
  const lines: number[] = [];
  const stack: Array<string | null> = [];
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') line++;
    else if (ch === '{') {
      const label = /([A-Za-z_$][\w$]*)\s*:\s*$/.exec(text.slice(Math.max(0, i - 80), i));
      stack.push(label ? label[1] : null);
    } else if (ch === '}') stack.pop();
    else if (ch === '.' && text.startsWith('...SELECT_', i) && stack[stack.length - 1] === 'with') {
      lines.push(line);
    }
  }
  return lines;
}

/** Replaces comments and string/template literal contents with spaces, keeping newlines. */
function blank(source: string): string {
  let out = '';
  for (let i = 0; i < source.length; ) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      while (i < source.length && source[i] !== '\n') (out += ' '), i++;
    } else if (two === '/*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (; i < stop; i++) out += source[i] === '\n' ? '\n' : ' ';
    } else if (source[i] === '"' || source[i] === "'" || source[i] === '`') {
      const quote = source[i];
      out += quote;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') (out += ' '), i++;
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += quote;
      i++;
    } else {
      out += source[i];
      i++;
    }
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === '__tests__' || name === 'generated' ? [] : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

// Explicit exceptions, as `path:line` -- empty on purpose; add with a reason.
const ALLOWLIST: string[] = [];

describe('no ...SELECT_ spread directly inside a relational query with', () => {
  it('flags a spread directly in with, and only there', () => {
    const bad = `db.query.x.findMany({ with: {\n  donation: { with: { campaign: true, ...SELECT_DONATION_GUEST_EMAIL } },\n} })`;
    expect(findSelectSpreadInWith(bad)).toEqual([2]);
    expect(findSelectSpreadInWith(`x({ with: { ...SELECT_A } })`)).toEqual([1]);

    const fine = [
      `x({ columns: { id: true, ...SELECT_A } })`,
      `x({ with: { donor: { columns: { id: true, ...SELECT_USER_EMAIL } } } })`,
      `x({ with: { a: true } }); const s = { ...SELECT_B };`,
      `// with: { ...SELECT_C }\nconst t = "with: { ...SELECT_D }";`,
    ];
    for (const src of fine) expect(findSelectSpreadInWith(src)).toEqual([]);
  });

  it('finds none in src/', () => {
    const root = join(process.cwd(), 'src');
    const violations = sourceFiles(root).flatMap((file) =>
      findSelectSpreadInWith(readFileSync(file, 'utf8')).map((n) => `${relative(process.cwd(), file)}:${n}`),
    );
    expect(violations.filter((v) => !ALLOWLIST.includes(v))).toEqual([]);
  });
});
