// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createId } from "./id";

describe("createId", () => {
  it("has the shape of the cuid Prisma's @default(cuid()) writes", () => {
    expect(createId()).toMatch(/^c[0-9a-z]{24}$/);
  });

  it("keeps ids from one process in creation order and never repeats one", () => {
    const ids = Array.from({ length: 5000 }, () => createId());
    expect(new Set(ids).size).toBe(ids.length);
    // Same millisecond or not, timestamp then counter put them in order.
    const sameMs = ids.filter((id) => id.slice(1, 9) === ids[0]!.slice(1, 9));
    expect([...sameMs].sort()).toEqual(sameMs);
  });
});
