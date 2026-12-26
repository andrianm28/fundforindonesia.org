import { NextRequest, NextResponse } from "next/server";
import { withHiddenAssignmentCheck } from "@/lib/withAssignmentCheck";
import { Assignment } from "@/generated/prisma/client";
import { count, desc, ilike, inArray } from "drizzle-orm";
import { db } from "@/db";
import { whereLookup } from "@/db/contact-writes";
import { user, userAssignment } from "@/db/schema";
import { lookupUserEmail, readUserEmail } from "@/lib/contact-fields";

export const GET = withHiddenAssignmentCheck(Assignment.ADMIN, async (req: NextRequest) => {
  const { searchParams } = new URL(req.url);

  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
  const limit = Math.max(1, Math.min(100, parseInt(searchParams.get("limit") || "10", 10)));
  const search = searchParams.get("search") || undefined;

  const skip = (page - 1) * limit;

  // A name is plaintext and searchable as a substring (ADR 0012 keeps names
  // readable). An address is not: it is a randomized ciphertext with a
  // deterministic HMAC beside it, and a deterministic value can only be looked
  // up by equality, never matched on a fragment. So a search that is an address
  // finds that one account, and anything else searches names. Decrypting every
  // account to run a substring match would be exactly what the scheme exists to
  // prevent, and it is the Admin list here, not a rare report.
  const isAddress = search !== undefined && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(search.trim());
  const where = isAddress
    ? whereLookup("user", lookupUserEmail(search.trim()))
    : search
      ? ilike(user.name, `%${search.replace(/[\\%_]/g, "\\$&")}%`)
      : undefined;

  // A page or limit that is not a number fails the request, as it did with
  // Prisma: `.limit(NaN)` would drop the LIMIT and answer every account.
  if (Number.isNaN(skip) || Number.isNaN(limit)) throw new Error("page and limit must be numbers");

  const [rows, [counted]] = await Promise.all([
    db
      .select({
        id: user.id,
        name: user.name,
        createdAt: user.createdAt,
        emailCiphertext: user.emailCiphertext,
        emailKeyId: user.emailKeyId,
      })
      .from(user)
      .where(where)
      .orderBy(desc(user.createdAt))
      .offset(skip)
      .limit(limit),
    db.select({ total: count() }).from(user).where(where),
  ]);
  const total = counted!.total;
  const held = rows.length
    ? await db
        .select({ userId: userAssignment.userId, assignment: userAssignment.assignment })
        .from(userAssignment)
        .where(inArray(userAssignment.userId, rows.map((row) => row.id)))
    : [];

  // Assignments are the only thing that grants power (ADR 0005), so they are
  // what the Admin sees and edits for each user. Each field is named rather
  // than spread: the address is decrypted for the panel, and the ciphertext and
  // lookup columns the query read must not travel to a browser, which is the
  // whole point of storing them.
  const users = rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    email: readUserEmail(row),
    assignments: held.filter((a) => a.userId === row.id).map((a) => a.assignment),
  }));

  const totalPages = Math.ceil(total / limit);

  return NextResponse.json({
    users,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  });
});
