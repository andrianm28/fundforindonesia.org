import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { count, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { notification } from "@/db/schema";

export async function GET(request: NextRequest) {
  const session = await getServerSession();

  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const { searchParams } = new URL(request.url);
  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
  const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") || "10", 10)));
  const skip = (page - 1) * limit;

  // Drizzle drops a NaN LIMIT silently, which would return every row; an
  // unreadable or absurd page or limit stays an error.
  if (!Number.isInteger(limit) || !(skip < 2 ** 63)) throw new Error("Invalid page or limit");

  const [notifications, [{ total }]] = await Promise.all([
    db
      .select({
        id: notification.id,
        type: notification.type,
        title: notification.title,
        message: notification.message,
        isRead: notification.isRead,
        link: notification.link,
        createdAt: notification.createdAt,
      })
      .from(notification)
      .where(eq(notification.userId, session.user.id))
      .orderBy(desc(notification.createdAt))
      .offset(skip)
      .limit(limit),
    db.select({ total: count() }).from(notification).where(eq(notification.userId, session.user.id)),
  ]);

  const totalPages = Math.ceil(total / limit);

  return NextResponse.json({
    notifications,
    total,
    page,
    limit,
    totalPages,
  });
}
