import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "@/lib/auth";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { notification } from "@/db/schema";

export async function PATCH(request: NextRequest) {
  const session = await getServerSession();

  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  let notificationIds: string[] | undefined;

  try {
    const body = await request.json();
    notificationIds = body.notificationIds;
  } catch {
    // If body is empty or invalid, mark all as read
    notificationIds = undefined;
  }

  let chosen: string[] | undefined;
  if (notificationIds && notificationIds.length > 0) {
    // Anything but a list of ids is refused, not matched against.
    if (!Array.isArray(notificationIds) || !notificationIds.every((id) => typeof id === "string")) {
      throw new Error("notificationIds must be a list of ids");
    }
    chosen = notificationIds;
  }

  const updated = await db
    .update(notification)
    .set({ isRead: true })
    .where(
      and(
        eq(notification.userId, session.user.id),
        eq(notification.isRead, false),
        chosen ? inArray(notification.id, chosen) : undefined,
      ),
    )
    .returning({ id: notification.id });

  return NextResponse.json({
    updatedCount: updated.length,
  });
}
