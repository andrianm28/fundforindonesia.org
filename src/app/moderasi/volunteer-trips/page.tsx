import Link from "next/link";
import { Assignment } from "@/generated/prisma/client";
import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { volunteerTrip } from "@/db/schema";
import { formatRupiah } from "@/lib/utils/currency";
import { requireAssignmentPage } from "@/lib/require-assignment-page";

// Reads the database with no request data of its own: force-dynamic so the
// queue is never served stale from a cache.
export const dynamic = "force-dynamic";

/**
 * The Verifier's queue of Submitted Volunteer Trips (ticket 34), oldest
 * first, the same order as GET /api/moderasi/volunteer-trips.
 */
export default async function ModerasiVolunteerTripsPage() {
  await requireAssignmentPage(Assignment.VERIFIER);

  const trips = await db.query.volunteerTrip.findMany({
    where: eq(volunteerTrip.status, "SUBMITTED"),
    columns: { id: true, title: true, destination: true, tripFeeAmount: true, createdAt: true },
    with: { user: { columns: { name: true } } },
    orderBy: asc(volunteerTrip.createdAt),
  });

  return (
    <div>
      <h1 className="text-xl font-semibold text-text">Volunteer Trip Menunggu Review</h1>
      <p className="text-sm text-text-secondary mt-1">Diurutkan dari yang paling lama menunggu.</p>

      <div className="mt-6 space-y-3">
        {trips.length === 0 && (
          <div className="bg-white rounded-xl border border-border p-8 text-center text-sm text-text-secondary">
            Tidak ada Volunteer Trip yang menunggu review.
          </div>
        )}
        {trips.map((trip) => (
          <Link
            key={trip.id}
            href={`/moderasi/volunteer-trips/${trip.id}`}
            className="block bg-white rounded-xl border border-border p-4 hover:border-[#0073E6] transition-colors"
          >
            <p className="text-sm font-medium text-text">{trip.title}</p>
            <p className="text-xs text-text-secondary mt-1">
              Fundraiser: {trip.user.name} · {trip.destination}
            </p>
            <p className="text-xs text-text-secondary">
              Trip Fee {formatRupiah(trip.tripFeeAmount)} · diajukan{" "}
              {new Date(trip.createdAt).toLocaleDateString("id-ID", {
                day: "numeric",
                month: "long",
                year: "numeric",
              })}
            </p>
          </Link>
        ))}
      </div>
    </div>
  );
}
