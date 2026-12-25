import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

/**
 * Row ids in the format Prisma's `@default(cuid())` writes (cuid v1), so a row
 * a Drizzle insert creates is indistinguishable from one Prisma created.
 *
 * Format matters for more than looks: several reads break ties with
 * `ORDER BY "createdAt", id` or `"setAt" DESC, id DESC`
 * (src/lib/money/escrow-hold-config.ts), and a cuid's leading timestamp and
 * counter keep ids from one process in creation order, as Prisma's did.
 *
 * Layout, 25 characters, base36: `c` + timestamp (8) + counter (4) +
 * fingerprint (4) + random (8). Not a secret and not a capability: an id is
 * never what authorises a request.
 */

const BASE = 36;
const BLOCK = 4;
const DISCRETE = BASE ** BLOCK;

function pad(value: string, size: number): string {
  return value.padStart(size, "0").slice(-size);
}

let counter = 0;

function nextCounter(): string {
  counter = counter < DISCRETE ? counter : 0;
  return pad((counter++).toString(BASE), BLOCK);
}

function fingerprint(): string {
  const pid = pad(process.pid.toString(BASE), 2);
  const host = hostname();
  let sum = host.length + BASE;
  for (const char of host) sum += char.charCodeAt(0);
  return pid + pad(sum.toString(BASE), 2);
}

const FINGERPRINT = fingerprint();

function randomBlock(): string {
  return pad(randomBytes(4).readUInt32BE(0).toString(BASE), BLOCK);
}

export function createId(): string {
  return (
    "c" +
    pad(Date.now().toString(BASE), 8) +
    nextCounter() +
    FINGERPRINT +
    randomBlock() +
    randomBlock()
  );
}
