import type { Database } from '@/db';
import { siteSetting } from '@/db/schema';
import {
  InvalidSiteSettingError,
  isSiteSettingKey,
  SITE_SETTING_KEYS,
  SITE_SETTING_SCHEMAS,
  type SiteSettingKey,
} from '@/lib/site-settings';

/** Apart from site-settings.ts because client components import that module, and this one imports the schema. */

/** An Admin replaces one section. Validated here, so the route and any later caller agree. */
export async function setSiteSetting(
  db: Database,
  params: { key: unknown; value: unknown; actorId: string },
): Promise<{ key: SiteSettingKey; value: unknown }> {
  const { key } = params;
  if (!isSiteSettingKey(key)) {
    throw new InvalidSiteSettingError(`Pengaturan tidak dikenal. Pilih salah satu dari: ${SITE_SETTING_KEYS.join(', ')}.`);
  }
  const parsed = SITE_SETTING_SCHEMAS[key].safeParse(params.value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first.path.length > 0 ? ` (${first.path.join('.')})` : '';
    throw new InvalidSiteSettingError(`${first.message}${where}`);
  }
  const value = parsed.data;
  const change = { value, updatedById: params.actorId, updatedAt: new Date() };
  await db
    .insert(siteSetting)
    .values({ key, ...change })
    .onConflictDoUpdate({ target: siteSetting.key, set: change });
  return { key, value };
}
