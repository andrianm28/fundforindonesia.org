import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getServerSession } from "@/lib/auth";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { updateWithContactReturning, type ContactUpdate } from "@/db/contact-writes";
import { user as userTable } from "@/db/schema";
import { readUserEmail, readUserPhone } from "@/lib/contact-fields";
import { guardRoute } from "@/lib/rate-limit-guard";
import { normaliseWhatsapp } from "@/lib/whatsapp";

const profileSchema = z
  .object({
    name: z
      .string()
      .min(2, "Nama minimal 2 karakter")
      .max(50, "Nama maksimal 50 karakter")
      .optional(),
    /** Empty string or null clears the number (PKS 3.1: optional). */
    whatsapp: z.string().max(30, "Nomor WhatsApp terlalu panjang").nullable().optional(),
    profileType: z.enum(["INDIVIDUAL", "ORGANISATION"]).optional(),
  })
  .refine((v) => v.name !== undefined || v.whatsapp !== undefined || v.profileType !== undefined, {
    message: "Tidak ada yang diubah",
  });

/** Perubahan profil per akun per jam. */
const PROFILE_PATCH_LIMIT = 30;
const PROFILE_PATCH_WINDOW_SECONDS = 60 * 60;

const PROFILE_SELECT = {
  id: userTable.id,
  name: userTable.name,
  avatar: userTable.avatar,
  profileType: userTable.profileType,
  emailCiphertext: userTable.emailCiphertext,
  emailKeyId: userTable.emailKeyId,
  phoneCiphertext: userTable.phoneCiphertext,
  phoneKeyId: userTable.phoneKeyId,
};

type ProfileRow = {
  id: string;
  name: string;
  avatar: string | null;
  profileType: "INDIVIDUAL" | "ORGANISATION";
  emailCiphertext: string;
  emailKeyId: string;
  phoneCiphertext: string | null;
  phoneKeyId: string | null;
};

function present(user: ProfileRow) {
  return {
    id: user.id,
    name: user.name,
    email: readUserEmail(user),
    avatar: user.avatar,
    whatsapp: readUserPhone(user),
    profileType: user.profileType,
  };
}

/**
 * GET /api/user/profile
 * The authenticated user's own profile, including the decrypted WhatsApp
 * number (their own data, for the settings form).
 */
export async function GET() {
  try {
    const session = await getServerSession();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const [user] = await db.select(PROFILE_SELECT).from(userTable).where(eq(userTable.id, session.user.id)).limit(1);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json(
      { user: present(user) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Error reading profile:", error);
    return NextResponse.json({ error: "Gagal memuat profil" }, { status: 500 });
  }
}

/**
 * PATCH /api/user/profile
 * Updates the authenticated user's name, WhatsApp number (stored encrypted,
 * ADR 0012) and profile type (Individu/Lembaga).
 */
export async function PATCH(request: NextRequest) {
  try {
    const session = await getServerSession();

    if (!session?.user) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      );
    }

    // Gagal-terbuka: pembatas rusak tidak boleh mengunci orang dari profilnya.
    const refused = await guardRoute(
      {
        scope: "user-profile-patch",
        subject: session.user.id,
        limit: PROFILE_PATCH_LIMIT,
        windowSeconds: PROFILE_PATCH_WINDOW_SECONDS,
        onUnavailable: "open",
      },
      { limited: "Terlalu banyak perubahan profil. Coba lagi nanti." },
    );
    if (refused) return refused;

    const body = await request.json();
    const result = profileSchema.safeParse(body);

    if (!result.success) {
      const fieldErrors = result.error.flatten().fieldErrors;
      return NextResponse.json(
        { error: "Validasi gagal", fieldErrors },
        { status: 400 }
      );
    }

    const data: ContactUpdate<"user"> = {};
    if (result.data.name !== undefined) data.name = result.data.name;
    if (result.data.profileType !== undefined) data.profileType = result.data.profileType;
    if (result.data.whatsapp !== undefined) {
      const phone = normaliseWhatsapp(result.data.whatsapp);
      if (!phone.ok) {
        return NextResponse.json(
          { error: "Validasi gagal", fieldErrors: { whatsapp: [phone.message] } },
          { status: 400 }
        );
      }
      data.phone = phone.value;
    }

    const [user] = await updateWithContactReturning(db, "user", eq(userTable.id, session.user.id), data, PROFILE_SELECT);
    if (!user) throw new Error("no user to update");

    return NextResponse.json({ user: present(user) });
  } catch (error) {
    console.error("Error updating profile:", error);
    return NextResponse.json(
      { error: "Gagal memperbarui profil" },
      { status: 500 }
    );
  }
}
