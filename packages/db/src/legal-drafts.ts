// The non-production legal drafts (MOD-03-DB-01b; ruling R12, TRX-131 (5)). Sign-up (C5) records
// the version of Terms, Privacy and Guidelines a member accepted, and `legal_documents` has no
// rows until MOD-16 authors the real documents in A30. This seeds placeholders so the flow can be
// built and tested on a laptop and in CI.
//
// The owner allowed placeholder text in the public repository on 9 Dec 2026: English only, status
// `draft`, version 0.9, never in production. Each text says it is a placeholder; none is legal
// text, and none carries `counsel_review_ref` (so `ck_legal_counsel_ref` keeps them from being
// published). Never a migration: a migration runs on every environment.

import type postgres from 'postgres';

export const LEGAL_DRAFT_VERSION = '0.9';
export const LEGAL_DRAFT_LOCALE = 'en';

/** The words every placeholder carries, in its title, its short version and its body. */
export const PLACEHOLDER_MARK = 'PLACEHOLDER';

export interface LegalDraft {
  kind: 'terms' | 'privacy' | 'guidelines' | 'biometric_notice';
  title: string;
  shortVersionMd: string;
  bodyMd: string;
}

const draft = (kind: LegalDraft['kind'], name: string, flow = 'sign-up'): LegalDraft => ({
  kind,
  title: `${name} (${PLACEHOLDER_MARK}, draft ${LEGAL_DRAFT_VERSION})`,
  shortVersionMd:
    `**${PLACEHOLDER_MARK}.** This is not the 1minitman ${name}. It exists only so ${flow} can ` +
    'be built and tested on a local or CI database.',
  bodyMd: [
    `# ${name}: ${PLACEHOLDER_MARK}`,
    '',
    `**${PLACEHOLDER_MARK}: not legal text.** This document is not the 1minitman ${name} and ` +
      `binds no one. It is seeded on local and CI databases only, so the ${flow} flow can record ` +
      'the version a test account accepted.',
    '',
    `The real ${name} are written and reviewed with counsel, then published in the admin ` +
      'console. This placeholder is never seeded in production or on a hosted environment.',
    '',
  ].join('\n'),
});

export const LEGAL_DRAFTS: readonly LegalDraft[] = [
  draft('terms', 'Terms of Service'),
  draft('privacy', 'Privacy Policy'),
  draft('guidelines', 'Community Guidelines'),
  // P-1492 (TRX-1267; GAP-MOD06-40): B3's notice, so a face check can be built and tested; the
  // real notice is the owner's and counsel's (GAP-MOD06-39).
  draft('biometric_notice', 'Biometric Notice', 'the face check'),
];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Why the seed must not run here, or null when it may. It refuses when the database reports
 * `app_env()` = `production`, and on any sign of a hosted environment: `APP_ENV` other than
 * `local` (a deploy sets it to its environment), a database host that is not this machine, or
 * `app_env()` = `staging`. The message names the host only, never the URL (it carries the password).
 */
export const legalDraftsRefusal = (input: {
  appEnv: string | undefined;
  url: string;
  databaseEnv: string;
}): string | null => {
  if (input.databaseEnv === 'production') {
    return 'The database reports app_env() = production: the legal placeholders are never seeded there.';
  }
  if (input.databaseEnv === 'staging') {
    return 'The database reports app_env() = staging, a hosted environment: the legal placeholders are not seeded there.';
  }
  const env = input.appEnv?.trim() || 'local';
  if (env !== 'local') {
    return `APP_ENV is ${env}, a hosted environment: the legal placeholders are seeded on local and CI databases only.`;
  }
  let host: string;
  try {
    host = new URL(input.url).hostname.toLowerCase();
  } catch {
    return 'DATABASE_MIGRATION_URL is not a valid URL.';
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    return `The database host ${host} is not this machine: the legal placeholders are seeded on local and CI databases only.`;
  }
  return null;
};

/**
 * Inserts the drafts that are missing (status `draft`, no counsel reference) and returns how many
 * it added. A row that exists for the kind, version and locale is left as it is, so the seed is
 * safe to run on every start.
 */
export const seedLegalDrafts = async (
  sql: postgres.Sql | postgres.TransactionSql,
): Promise<number> => {
  let added = 0;
  for (const doc of LEGAL_DRAFTS) {
    const rows = await sql`
      INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md, status)
      VALUES (${doc.kind}, ${LEGAL_DRAFT_VERSION}, ${LEGAL_DRAFT_LOCALE}, ${doc.title},
              ${doc.shortVersionMd}, ${doc.bodyMd}, 'draft')
      ON CONFLICT (kind, version, locale) DO NOTHING
      RETURNING id`;
    added += rows.length;
  }
  return added;
};

/** The database's own environment, `app_env()` (`development` when `app.env` is unset). */
export const databaseEnv = async (sql: postgres.Sql | postgres.TransactionSql): Promise<string> => {
  const [row] = await sql<{ env: string }[]>`SELECT app_env() AS env`;
  return row?.env ?? 'development';
};
