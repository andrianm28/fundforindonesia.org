import { NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { and, count, eq } from "drizzle-orm";
import { db } from "@/db";
import { notification } from "@/db/schema";

export async function GET() {
  const session = await getServerSession();

  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const [{ unread }] = await db
    .select({ unread: count() })
    .from(notification)
    .where(and(eq(notification.userId, session.user.id), eq(notification.isRead, false)));

  return NextResponse.json({ count: unread });
}
