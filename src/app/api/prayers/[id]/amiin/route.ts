import { NextRequest, NextResponse } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { isForeignKeyViolation } from '@/db/errors';
import { aamiinMark, prayer } from '@/db/schema';
import { publicPrayerCondition } from '@/lib/prayer-moderation';
import { resolveAamiinVisitor, setAamiinCookie } from '@/lib/aamiin';
import { clientAddress } from '@/lib/client-ip';
import { guardRoute } from '@/lib/rate-limit-guard';

/**
 * Per client address per hour. A script without cookies gets a new guest id
 * per call, so the cookie alone cannot stop inflation; this bounds it. Generous
 * enough for people behind one shared address (a mosque, an office) giving
 * Aamiin to many Prayers. Fail-open: a limiter outage must not block a prayer.
 */
const AMIIN_LIMIT = 120;
const AMIIN_WINDOW_SECONDS = 60 * 60;

/** Thrown inside the transaction so everything it wrote is rolled back. */
class PrayerNoLongerPublic extends Error {}

/**
 * POST /api/prayers/[id]/amiin -- one Aamiin per (Prayer, visitor) (PKS
 * pemenuhan 15). The mark and the counter move together in one transaction:
 * the mark is inserted with ON CONFLICT DO NOTHING, so two racing requests from the same visitor cannot both
 * insert it, and `amiinCount` rises only for the request whose insert took.
 * The increment is guarded by the public Prayer rule: a Prayer a moderator
 * hid or deleted meanwhile counts nothing, the mark is rolled back, and the
 * answer is the 404 of a Prayer that is gone (PKS 3.7c).
 *
 * Answers { id, amiinCount, alreadyAamiin }.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const refused = await guardRoute(
      {
        scope: 'prayer-amiin',
        subject: clientAddress(request.headers),
        limit: AMIIN_LIMIT,
        windowSeconds: AMIIN_WINDOW_SECONDS,
        onUnavailable: 'open',
      },
      { limited: 'Terlalu banyak Aamiin dari alamat ini. Coba lagi nanti.' },
    );
    if (refused) return refused;

    const { id } = await params;

    const publicPrayer = and(eq(prayer.id, id), publicPrayerCondition());
    const [found] = await db.select({ id: prayer.id }).from(prayer).where(publicPrayer).limit(1);
    if (!found) {
      return NextResponse.json({ error: 'Doa tidak ditemukan' }, { status: 404 });
    }

    const visitor = await resolveAamiinVisitor(request);

    let outcome: { amiinCount: number; alreadyAamiin: boolean };
    try {
      outcome = await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(aamiinMark)
          // Set here, as Prisma's client did, not left to the column default.
          .values({ prayerId: id, marker: visitor.marker, createdAt: new Date() })
          .onConflictDoNothing()
          .returning({ id: aamiinMark.id });
        if (inserted.length > 0) {
          const counted = await tx
            .update(prayer)
            .set({ amiinCount: sql`${prayer.amiinCount} + 1` })
            .where(publicPrayer)
            .returning({ id: prayer.id });
          if (counted.length === 0) throw new PrayerNoLongerPublic();
        }
        const [current] = await tx.select({ amiinCount: prayer.amiinCount }).from(prayer).where(eq(prayer.id, id)).limit(1);
        if (!current) throw new Error('Prayer vanished inside the Aamiin transaction');
        return { amiinCount: current.amiinCount, alreadyAamiin: inserted.length === 0 };
      });
    } catch (error) {
      // The Prayer was hard-deleted between the read and the insert, so the
      // mark's foreign key has nothing to point at. Same answer as a gone Prayer.
      if (error instanceof PrayerNoLongerPublic || isForeignKeyViolation(error)) {
        return NextResponse.json({ error: 'Doa tidak ditemukan' }, { status: 404 });
      }
      throw error;
    }

    const response = NextResponse.json({ id, ...outcome });
    if (visitor.newCookie) setAamiinCookie(response, visitor.newCookie);
    return response;
  } catch (error) {
    console.error('Error incrementing amiin count:', error);
    return NextResponse.json({ error: 'Gagal menambahkan amiin' }, { status: 500 });
  }
}
