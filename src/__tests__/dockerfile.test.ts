// @vitest-environment node
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CANONICAL_PUBLIC_URL } from "@/lib/public-url";

/**
 * Guards the Dockerfile that cd.yml builds for production (ticket 05).
 *
 * The image is built once in Actions and deployed as-is, so everything Next
 * inlines at build time must be a build arg that cd.yml can set, not a value
 * hardcoded here. The migrate target must be able to run the migration runner
 * on its own, and neither image may run as root.
 */
const dockerfile = readFileSync(resolve("Dockerfile"), "utf8");

/** Instructions per stage, keyed by the stage name in `FROM … AS name`. */
function stages(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const raw of dockerfile.replace(/\\\n\s*/g, " ").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const from = line.match(/^FROM\s+\S+\s+AS\s+(\S+)$/i);
    if (from) {
      current = [];
      out.set(from[1], current);
      continue;
    }
    current?.push(line);
  }
  return out;
}

const byStage = stages();
const stage = (name: string) => {
  const s = byStage.get(name);
  if (!s) throw new Error(`stage ${name} not found`);
  return s;
};

describe("Dockerfile", () => {
  it("takes the build-time public values as build args, with production's values as defaults", () => {
    const builder = stage("builder");
    expect(builder).toContain('ARG NEXT_PUBLIC_BASE_URL="https://fundforindonesia.org"');
    expect(builder).toContain('ARG NEXTAUTH_URL="https://galang.fundforindonesia.org"');
    expect(builder).toContain('ARG NEXT_PUBLIC_DONATIONS_ENABLED="false"');
    expect(builder).toContain("ENV NEXT_PUBLIC_BASE_URL=$NEXT_PUBLIC_BASE_URL");
    expect(builder).toContain("ENV NEXTAUTH_URL=$NEXTAUTH_URL");
    expect(builder).toContain("ENV NEXT_PUBLIC_DONATIONS_ENABLED=$NEXT_PUBLIC_DONATIONS_ENABLED");
  });

  it("defaults NEXT_PUBLIC_BASE_URL to the canonical public domain, the same in cd.yml and the app", () => {
    const cd = readFileSync(resolve(".github/workflows/cd.yml"), "utf8");
    expect(CANONICAL_PUBLIC_URL).toBe("https://fundforindonesia.org");
    expect(stage("builder")).toContain(`ARG NEXT_PUBLIC_BASE_URL="${CANONICAL_PUBLIC_URL}"`);
    expect(cd).toContain(`NEXT_PUBLIC_BASE_URL=\${{ vars.NEXT_PUBLIC_BASE_URL || '${CANONICAL_PUBLIC_URL}' }}`);
  });

  it("hardcodes no production URL outside the build arg defaults", () => {
    const hardcoded = dockerfile
      .split("\n")
      .filter((l) => l.includes("fundforindonesia") && !l.trim().startsWith("ARG ") && !l.trim().startsWith("#"));
    expect(hardcoded).toEqual([]);
  });

  it("has a migrate target that runs the migration runner as a non-root user, with only pg's tree from the lock", () => {
    const migrate = stage("migrate");
    expect(migrate).toContain("COPY --chown=node:node scripts/migrate.mjs ./scripts/");
    expect(migrate).toContain("COPY --chown=node:node prisma/migrations ./prisma/migrations");
    expect(migrate).toContain("USER node");
    expect(migrate).toContain('CMD ["node", "scripts/migrate.mjs"]');
    const install = migrate.filter((l) => /\bnpm (install|ci|i)\b/.test(l)).join("\n");
    expect(migrate).toContain("COPY package-lock.json scripts/pg-lock.mjs /tmp/");
    expect(install).toMatch(/node \/tmp\/pg-lock\.mjs \/tmp\/package-lock\.json \/app\s+&& npm ci /);
    // Nothing is resolved afresh: no `npm install`, no package named.
    expect(install).not.toMatch(/\bnpm (install|i)\b|\bpg@/);
  });

  it("cuts the lock down to pg's whole tree, at the locked versions and hashes", () => {
    const out = mkdtempSync(join(tmpdir(), "pg-lock-"));
    try {
      execFileSync(process.execPath, ["scripts/pg-lock.mjs", "package-lock.json", out]);
      const read = (file: string) => JSON.parse(readFileSync(join(out, file), "utf8"));
      const locked = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
      const { packages } = read("package-lock.json");
      const paths = Object.keys(packages).filter(Boolean);

      for (const path of paths) expect(packages[path]).toEqual(locked[path]);
      // Direct, transitive and optional dependencies.
      for (const name of ["pg", "pg-types", "postgres-interval", "xtend", "pg-cloudflare"]) {
        expect(paths).toContain(`node_modules/${name}`);
      }
      expect(paths).not.toContain("node_modules/next");
      expect(read("package.json").dependencies).toEqual({ pg: locked["node_modules/pg"].version });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  // Ticket 14: an `npm install` in the runner reifies the whole dependency
  // tree (next's SWC compiler, prisma's CLI and studio, typescript, …), which
  // made the image over a gigabyte. The standalone output already holds every
  // runtime file the server needs, the Prisma client included (webpack
  // bundles it), so the runner installs nothing and copies no node_modules.
  it("runs the app from the standalone output alone, installing no packages in the runner", () => {
    const runner = stage("runner");
    expect(runner.filter((l) => /\bnpm (install|ci|i|exec|run)\b|\bnpx /.test(l) && !/rm -rf/.test(l))).toEqual([]);
    const copies = runner.filter((l) => l.startsWith("COPY "));
    expect(copies.filter((l) => /node_modules|src\/generated|\/app\/prisma/.test(l) && !l.includes("--from=sharp"))).toEqual([]);
    expect(copies).toContain("COPY --from=builder /app/.next/standalone ./");
  });

  // Trivy (cd.yml) blocks fixable HIGH advisories; npm's own bundled modules
  // and unpatched Alpine packages carried some. The server needs neither npm.
  it("patches Alpine packages and ships no npm or corepack in the runner and migrate images", () => {
    for (const name of ["runner", "migrate"]) {
      const text = stage(name).join("\n");
      expect(text, name).toMatch(/apk upgrade --no-cache/);
      expect(text, name).toMatch(/rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/lib\/node_modules\/corepack/);
    }
  });

  // cd.yml keeps image layers between runs, so `apk upgrade` alone would be
  // answered from the cache for as long as the lines above it stay the same,
  // and the patches it brought in would be weeks old. The date makes it run again.
  it("runs the Alpine upgrade again each day, in every image cd.yml builds", () => {
    for (const name of ["runner", "migrate"]) {
      const lines = stage(name);
      const arg = lines.findIndex((l) => l.startsWith("ARG ALPINE_PATCH_DATE"));
      expect(arg, name).toBeGreaterThanOrEqual(0);
      expect(lines.findIndex((l) => l.includes("apk upgrade")), name).toBeGreaterThan(arg);
    }
    const cd = readFileSync(resolve(".github/workflows/cd.yml"), "utf8");
    const builds = cd.split(/^      - (?=name:|uses:)/m).filter((step) => step.includes("docker/build-push-action@"));
    expect(builds).toHaveLength(5);
    for (const step of builds) {
      const args = step.includes("build-args: *build-args") ? cd.slice(cd.indexOf("&build-args")).split("cache-from")[0] : step;
      expect(args, step.split("\n")[0]).toContain("ALPINE_PATCH_DATE=${{ steps.patch-date.outputs.date }}");
    }
  });

  // next/image needs sharp in a standalone build. It is installed on its own,
  // at an exact version, for the image's own platform (alpine/musl), and Next
  // loads it from there through NEXT_SHARP_PATH (next/dist/server/image-optimizer).
  it("gives the runner sharp at a pinned version from its own stage, where Next looks for it", () => {
    const sharp = stage("sharp");
    expect(sharp).toContainEqual(expect.stringMatching(/^ARG SHARP_VERSION="\d+\.\d+\.\d+"$/));
    expect(sharp).toContainEqual(expect.stringMatching(/npm install .*sharp@\$SHARP_VERSION/));
    const runner = stage("runner");
    expect(runner).toContain("COPY --from=sharp /opt/sharp/node_modules /opt/sharp/node_modules");
    expect(runner).toContain("ENV NEXT_SHARP_PATH=/opt/sharp/node_modules/sharp");
  });

  it("is proven by cd.yml: sharp really loads in the built app image, and both image sizes are reported", () => {
    const cd = readFileSync(resolve(".github/workflows/cd.yml"), "utf8");
    // The optimizer is off, so /api/health would pass with sharp broken; this
    // runs sharp itself, through the same path Next uses.
    expect(cd).toMatch(/docker run --rm local\/app:candidate node -e '[^']*require\(process\.env\.NEXT_SHARP_PATH\)/);
    // Ticket 14 asked for the size to be measured; keep it visible on every run.
    expect(cd).toMatch(/docker image inspect --format '\{\{\.Size\}\}' local\/app:candidate/);
    expect(cd).toMatch(/docker image inspect --format '\{\{\.Size\}\}' local\/migrate:candidate/);
  });

  // Audit OPS-4: a floating `node:26-alpine` moves on any rebuild.
  it("pins every base image to an exact Node version, not a floating major tag", () => {
    const froms = readFileSync(resolve("Dockerfile"), "utf8").split("\n").filter((l) => /^FROM\s/.test(l));
    expect(froms.length).toBeGreaterThan(0);
    for (const f of froms) expect(f, f).toMatch(/^FROM node:26\.\d+\.\d+-alpine AS /);
  });

  it("builds the app runtime by default, as the non-root nextjs user", () => {
    expect(Array.from(byStage.keys()).at(-1)).toBe("runner");
    expect(stage("runner")).toContain("USER nextjs");
  });
});
