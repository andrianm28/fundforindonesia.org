import { dbDouble, rendered, statements, type Statement } from './db-double';

/**
 * The slice of `db` that filing a Partnership Inquiry touches, over
 * tests/support/db-double.ts: the Program read, the Inquiry and Document
 * inserts and the Inquiry read before a proposal is stored. Inserted values
 * are what src/db/contact-writes.ts sealed, so the rows hold ciphertext.
 */
export type ProgramRow = { id: string; title: string; slug: string; sector: string };

export const PROGRAM: ProgramRow = {
  id: 'program-1',
  title: 'Klinik Keliling Pesisir',
  slug: 'klinik-keliling-pesisir',
  sector: 'HEALTH',
};

export function makeInquiryCreateDb(programs: ProgramRow[] = [PROGRAM]) {
  const inquiries: Record<string, unknown>[] = [];
  const documents: Record<string, unknown>[] = [];
  let documentFailure: Error | null = null;

  statements.select.mockReset();
  statements.select.mockImplementation(async ({ table, where }: Statement) => {
    const id = rendered(where).params[0];
    const rows = table === 'Program' ? programs : table === 'PartnershipInquiry' ? inquiries : null;
    if (!rows) throw new Error(`unexpected read of ${table}`);
    return rows.filter((row) => (row as { id?: unknown }).id === id).map((row) => ({ ...row }));
  });
  statements.insert.mockReset();
  statements.insert.mockImplementation(async ({ table, values }: Statement) => {
    if (table === 'PartnershipInquiry') {
      const row = { id: `inquiry-${inquiries.length + 1}`, ...values };
      inquiries.push(row);
      return [{ ...row }];
    }
    if (table === 'Document') {
      if (documentFailure) throw documentFailure;
      const row = { id: `doc-${documents.length + 1}`, ...values };
      documents.push(row);
      return [row];
    }
    throw new Error(`unexpected insert into ${table}`);
  });

  return {
    db: dbDouble,
    inquiries,
    documents,
    failDocumentInsert(error: Error) {
      documentFailure = error;
    },
  };
}
