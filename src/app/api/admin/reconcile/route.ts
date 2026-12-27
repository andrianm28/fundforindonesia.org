import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { transactionWithin } from '@/db/transaction-limits';
import { withHiddenAssignmentCheck } from '@/lib/withAssignmentCheck';
import { Assignment } from '@/generated/prisma/client';
import { buildReconciliationReport } from '@/lib/money/reconciliation-report';

/**
 * GET /api/admin/reconcile -- ADMIN-only reconciliation report. Reports, never
 * corrects; what each field means is documented on buildReconciliationReport
 * (src/lib/money/reconciliation-report.ts), which /admin/reconciliation reads too.
 */
export const GET = withHiddenAssignmentCheck(Assignment.ADMIN, async (_req: NextRequest) => {
  const report = await transactionWithin(db, { maxWaitMs: 2_000, timeoutMs: 5_000 }, buildReconciliationReport);

  return NextResponse.json(report);
});
