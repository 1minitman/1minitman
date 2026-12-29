import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { queuePublishRun } from '../../cms';
import { siteLocales, type LanguageRow } from '../../platform-config';

// GAP-MOD15-36 (P-1176, TRX-950): a change to the `languages` catalogue that changes the
// website's languages queues a site build, as a `site_settings.locales` change does (P-1084,
// TRX-860). The run goes into the same outbox in the same transaction (`cms_publish_runs`,
// P-0853), so a refused or rolled-back change queues nothing, and `site.publish` builds once for
// every run queued; a failure to queue fails the change, as it does for a CMS edit.

type Row = Record<string, unknown>;

/** Queues the site build a language change needs; whether it queued one. */
export type LanguageSiteQueue = (
  tx: Tx,
  before: Row | null,
  after: Row,
  startedBy: string | null | undefined,
) => Promise<boolean>;

const languageOf = (row: Row): LanguageRow => ({
  code: String(row.code),
  nativeName: String(row.native_name ?? ''),
  isAppLocale: row.is_app_locale === true,
  isActive: row.is_active === true,
  popularity: Number(row.popularity ?? 0),
});

/** The language's entry in the website's config (`GET /public/v1/config` `locales`), or null. */
const siteEntry = (row: Row | null, listed: unknown) =>
  row ? (siteLocales(listed, [languageOf(row)])[0] ?? null) : null;

/**
 * Whether a change from `before` to `after` changes the website's languages, given the codes
 * `site_settings.locales` lists: the language's entry appears, goes, or changes (name, enabled),
 * or its popularity changes while it is ordered by popularity (on the site but not listed).
 * Anything else (aliases, a language the site does not show, a change to the same values) does not.
 */
export const changesSite = (before: Row | null, after: Row, listed: unknown): boolean => {
  const was = siteEntry(before, listed);
  const is = siteEntry(after, listed);
  if (!was && !is) return false;
  if (JSON.stringify(was) !== JSON.stringify(is)) return true;
  const byPopularity = (was !== null && !was.enabled) || (is !== null && !is.enabled);
  return byPopularity && Number(before?.popularity) !== Number(after.popularity);
};

/** Reads `site_settings.locales` and queues one run when the change reaches the website. */
export const queueLanguageSiteBuild: LanguageSiteQueue = async (tx, before, after, startedBy) => {
  const [setting] = (await tx.execute(
    sql`SELECT value FROM site_settings WHERE key = 'locales'`,
  )) as unknown as { value: unknown }[];
  if (!changesSite(before, after, setting?.value)) return false;
  await queuePublishRun(tx, {
    entityType: 'languages',
    entityId: String(after.code),
    // `languages` has no version column: 1, as for redirects.
    version: 1,
    trigger: 'settings',
    startedBy,
  });
  return true;
};
