// Cuts package-lock.json down to `pg` and everything it pulls in, for the
// migrate image (Dockerfile): `npm ci` on the result installs the locked
// version of the whole tree, checked against the locked integrity hashes.
//
//   node scripts/pg-lock.mjs <package-lock.json> <output directory>

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [source, out] = process.argv.slice(2);
const lock = JSON.parse(readFileSync(source, "utf8"));
const kept = new Map();

/** The entry Node would load for `name` required from `from`, as a lock path. */
function locate(name, from) {
  for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")))) {
    const path = `${base ? `${base}/` : ""}node_modules/${name}`;
    if (lock.packages[path]) return path;
    if (!base) return undefined;
  }
}

function keep(name, from) {
  const path = locate(name, from);
  if (!path) throw new Error(`package-lock.json has no entry for ${name}`);
  if (kept.has(path)) return;
  const entry = lock.packages[path];
  kept.set(path, entry);
  for (const dependency of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) keep(dependency, path);
  for (const peer of Object.keys(entry.peerDependencies ?? {})) {
    if (!entry.peerDependenciesMeta?.[peer]?.optional) keep(peer, path);
  }
}

keep("pg", "");
const root = { name: "migrate", version: "0.0.0", dependencies: { pg: kept.get("node_modules/pg").version } };
writeFileSync(join(out, "package.json"), `${JSON.stringify(root, null, 2)}\n`);
writeFileSync(
  join(out, "package-lock.json"),
  `${JSON.stringify({ ...root, lockfileVersion: 3, requires: true, packages: { "": root, ...Object.fromEntries(kept) } }, null, 2)}\n`,
);
