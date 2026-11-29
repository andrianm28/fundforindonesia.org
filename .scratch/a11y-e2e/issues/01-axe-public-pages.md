# 01: Public pages pass an automated axe accessibility check in e2e

**What to build:** FFI has no automated accessibility check. The e2e suite (`tests/e2e/`, Playwright against the production bundle in CI's `e2e` job) checks behaviour and status codes, but nothing catches a missing label, a contrast failure, or a button with no accessible name. Add `@axe-core/playwright` as a devDependency and one spec, `tests/e2e/a11y.spec.ts`, that runs axe on the public pages a donor actually walks through:

- `/` (beranda)
- `/explore/all` and `/explore/${CATEGORY_SLUG}`
- `/campaign/${ACTIVE_SLUG}` (public campaign page)
- `/campaign/${ACTIVE_SLUG}/donate` (donation form, before submitting)
- `/login` and `/register`
- `/search?q=bencana`

Rules:
- Scan with the WCAG 2.0/2.1 A and AA tags (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`).
- The test fails on violations with impact `serious` or `critical`. `minor`/`moderate` are attached to the test report (`testInfo.attach`) but do not fail it, so the first PR is not blocked by low-impact noise.
- Use the slugs from `tests/e2e/fixtures.ts`; no new seed data unless a page needs it.
- Existing serious/critical violations found on the first run are fixed in the same PR when the fix is small (labels, alt text, `aria-label`, contrast tokens). Anything larger goes into a new ticket in this directory and is excluded by rule id + selector with a comment linking that ticket. No blanket `disableRules`.
- Runs in all three Playwright projects (Mobile, Tablet, Desktop) like the other specs; CI keeps `workers: 1`.

Origin: evaluation of qaskills.sh (2026-11-28) found this to be the only real QA gap; owner chose to close it with a normal ticket instead of installing third-party skills.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `@axe-core/playwright` added as a devDependency (latest stable), lockfile updated
- [ ] `tests/e2e/a11y.spec.ts` scans the eight pages above with the WCAG A/AA tags and fails on `serious`/`critical`
- [ ] Lower-impact findings are attached to the report, not silently dropped
- [ ] First-run serious/critical findings are either fixed or excluded narrowly with a linked follow-up ticket
- [ ] CI `e2e` job green; vitest full suite and `tsc` unchanged

## Comments
