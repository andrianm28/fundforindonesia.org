import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/db';
import { insertWithContact, whereLookup } from '@/db/contact-writes';
import { user as userTable, userConsent } from '@/db/schema';
import { lookupUserEmail, readUserEmail } from '@/lib/contact-fields';
import { consentRows } from '@/lib/consent';
import { normaliseWhatsapp } from '@/lib/whatsapp';
import { clientAddress } from '@/lib/client-ip';
import { guardRoute } from '@/lib/rate-limit-guard';

// No password (ADR 0026). One typed here would be typed by whoever typed the
// address, who may not own it: a password set before the owner ever proved
// the address is a key the owner never saw (pre-registration takeover). The
// account is entered only through a code mailed to the address; an unknown
// `password` key is stripped by zod.
const registerSchema = z.object({
  name: z.string().min(1, 'Nama harus diisi'),
  email: z.string().email('Format email tidak valid'),
  /** Opsional (PKS 3.1). Divalidasi dan dinormalkan di bawah, disimpan terenkripsi. */
  whatsapp: z.string().max(30, 'Nomor WhatsApp terlalu panjang').nullish(),
  profileType: z.enum(['INDIVIDUAL', 'ORGANISATION']).default('INDIVIDUAL'),
  // Dua centang wajib (PKS 3.1): ditegakkan di sini, bukan hanya di formulir.
  acceptTerms: z.literal(true, { message: 'Anda harus menyetujui Syarat Layanan' }),
  acceptPrivacy: z.literal(true, { message: 'Anda harus menyetujui Kebijakan Privasi' }),
});

/** Per client per hour. Fail-open: a limiter outage must not close registration. */
const REGISTER_LIMIT = 10;
const REGISTER_WINDOW_SECONDS = 60 * 60;

export async function POST(request: NextRequest) {
  // Counted before the body is read: every attempt, valid or not, costs one.
  const refused = await guardRoute(
    {
      scope: 'auth-register',
      subject: clientAddress(request.headers),
      limit: REGISTER_LIMIT,
      windowSeconds: REGISTER_WINDOW_SECONDS,
      onUnavailable: 'open',
    },
    { limited: 'Terlalu banyak percobaan pendaftaran. Coba lagi nanti.' },
  );
  if (refused) return refused;

  try {
    const body = await request.json();

    const result = registerSchema.safeParse(body);
    if (!result.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of result.error.issues) {
        const field = issue.path[0] as string;
        if (!fieldErrors[field]) {
          fieldErrors[field] = issue.message;
        }
      }
      return NextResponse.json(
        { message: 'Validasi gagal', errors: fieldErrors },
        { status: 400 }
      );
    }

    const { name, email, whatsapp, profileType } = result.data;

    const phone = normaliseWhatsapp(whatsapp);
    if (!phone.ok) {
      return NextResponse.json(
        { message: 'Validasi gagal', errors: { whatsapp: phone.message } },
        { status: 400 }
      );
    }

    // The duplicate check goes through the lookup HMAC, so it finds the address
    // however it was typed -- including the case the old case-sensitive unique
    // let a second account be created with (ADR 0012).
    const [existingUser] = await db
      .select({ id: userTable.id })
      .from(userTable)
      .where(whereLookup('user', lookupUserEmail(email)))
      .limit(1);

    if (existingUser) {
      return NextResponse.json(
        { message: 'Email sudah terdaftar' },
        { status: 409 }
      );
    }


    // The repository seals the address and number (ADR 0012). The acceptance
    // is written in the same transaction as the account: there is no account
    // without its record (PKS 3.1, 3.8).
    const user = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await insertWithContact(tx, 'user', {
        name,
        passwordHash: null,
        profileType,
        email,
        phone: phone.value,
        createdAt: now,
      });
      await tx.insert(userConsent).values(consentRows(created.id, now));
      return created;
    });

    return NextResponse.json(
      {
        message: 'Registrasi berhasil',
        user: {
          id: user.id,
          name: user.name,
          email: readUserEmail(user),
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Registration error:', error);
    return NextResponse.json(
      { message: 'Terjadi kesalahan server' },
      { status: 500 }
    );
  }
}
