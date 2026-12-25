import { notFound } from 'next/navigation';
import { getServerSession } from '@/lib/auth';
import { hasAssignment } from '@/lib/assignment';
import type { Assignment } from '@/generated/prisma/client';

/**
 * The first line of every Admin and Moderasi page: the signed-in operator, or
 * the 404 of a page that does not exist (ticket 90).
 *
 * The layout's own check is not enough. The App Router runs a page even when
 * the layout above it calls notFound(), and sends what the page rendered with
 * the response; the proxy goes by the assignments in the cookie, which stay as
 * they were at sign-in. The session here is read from the database, so an
 * assignment taken away ends access on the next request.
 *
 * Await it before reading anything else, `params` aside.
 */
export async function requireAssignmentPage(required: Assignment) {
  const session = await getServerSession();
  if (!session?.user || !hasAssignment(session.user.assignments, required)) notFound();
  return session.user;
}
