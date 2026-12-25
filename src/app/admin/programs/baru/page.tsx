import Link from 'next/link';
import { AdminProgramForm } from '@/components/admin/AdminProgramForm';
import { Assignment } from '@/generated/prisma/client';
import { requireAssignmentPage } from '@/lib/require-assignment-page';

/** Program baru: the create form (ticket 78). */
export default async function AdminNewProgramPage() {
  await requireAssignmentPage(Assignment.ADMIN);
  return (
    <div>
      <div className="mb-8">
        <Link href="/admin/programs" className="text-sm text-primary">
          &larr; Daftar Program
        </Link>
        <h1 className="mt-2 text-2xl font-bold text-gray-900">Program baru</h1>
      </div>
      <AdminProgramForm />
    </div>
  );
}
