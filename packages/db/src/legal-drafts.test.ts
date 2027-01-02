import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import {
  databaseEnv,
  LEGAL_DRAFT_VERSION,
  LEGAL_DRAFTS,
  legalDraftsRefusal,
  PLACEHOLDER_MARK,
  seedLegalDrafts,
} from './legal-drafts';
import { databaseReady } from './test-env';

const LOCAL_URL = 'postgres://minitman:minitman@localhost:5432/minitman';
const HOSTED_URL = 'postgres://owner:secret@ep-example-123456.eu-central-1.aws.neon.tech/neondb';

describe('the placeholders', () => {
  test('Terms, Privacy and Guidelines, each marked placeholder in title, short version and body', () => {
    expect(LEGAL_DRAFTS.map((doc) => doc.kind)).toEqual([
      'terms',
      'privacy',
      'guidelines',
      // P-1492: B3's notice.
      'biometric_notice',
    ]);
    for (const doc of LEGAL_DRAFTS) {
      expect(doc.title).toContain(PLACEHOLDER_MARK);
      expect(doc.shortVersionMd).toContain(PLACEHOLDER_MARK);
      expect(doc.bodyMd).toContain(`${PLACEHOLDER_MARK}: not legal text`);
      // ck_legal_short [TR §6.2]: at most 600 characters.
      expect(doc.shortVersionMd.length).toBeLessThanOrEqual(600);
    }
  });
});

describe('legalDraftsRefusal', () => {
  test('a local database with APP_ENV local (or unset) may be seeded', () => {
    for (const appEnv of ['local', undefined, '']) {
      expect(legalDraftsRefusal({ appEnv, url: LOCAL_URL, databaseEnv: 'development' })).toBeNull();
    }
    expect(
      legalDraftsRefusal({
        appEnv: 'local',
        url: 'postgres://u:p@[::1]:5432/db',
        databaseEnv: 'development',
      }),
    ).toBeNull();
  });

  test('refuses a database that reports app_env() = production, whatever else is set', () => {
    expect(
      legalDraftsRefusal({ appEnv: 'local', url: LOCAL_URL, databaseEnv: 'production' }),
    ).toContain('production');
  });

  test('refuses every hosted marker: app_env() staging, APP_ENV not local, a remote host', () => {
    expect(
      legalDraftsRefusal({ appEnv: 'local', url: LOCAL_URL, databaseEnv: 'staging' }),
    ).toContain('staging');
    for (const appEnv of ['staging', 'production']) {
      expect(legalDraftsRefusal({ appEnv, url: LOCAL_URL, databaseEnv: 'development' })).toContain(
        `APP_ENV is ${appEnv}`,
      );
    }
    const remote = legalDraftsRefusal({
      appEnv: 'local',
      url: HOSTED_URL,
      databaseEnv: 'development',
    });
    expect(remote).toContain('is not this machine');
    expect(remote).not.toContain('secret');
  });

  test('refuses a URL it cannot read', () => {
    expect(
      legalDraftsRefusal({ appEnv: 'local', url: 'not a url', databaseEnv: 'development' }),
    ).toContain('not a valid URL');
  });
});

// On a real database: `pnpm services:up && pnpm db:migrate && pnpm db:roles`. Every write here is
// rolled back.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/** Runs `run` in a transaction that is always rolled back; assertion failures still surface. */
const rolledBack = async (run: (tx: postgres.TransactionSql) => Promise<void>) => {
  const rollback = new Error('rollback');
  await owner
    .begin(async (tx) => {
      await run(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
};

describe.skipIf(!ready)('seedLegalDrafts on PostgreSQL', () => {
  test('adds the four drafts once: English, 0.9, status draft, no counsel reference', async () => {
    await rolledBack(async (tx) => {
      await tx`DELETE FROM legal_documents WHERE version = ${LEGAL_DRAFT_VERSION} AND locale = 'en'
               AND kind IN ('terms', 'privacy', 'guidelines', 'biometric_notice')`;
      expect(await seedLegalDrafts(tx)).toBe(4);
      expect(await seedLegalDrafts(tx)).toBe(0);
      const rows = await tx<
        {
          kind: string;
          status: string;
          counsel_review_ref: string | null;
          published_at: Date | null;
        }[]
      >`SELECT kind, status, counsel_review_ref, published_at FROM legal_documents
        WHERE version = ${LEGAL_DRAFT_VERSION} AND locale = 'en' ORDER BY kind::text`;
      expect([...rows]).toEqual([
        { kind: 'biometric_notice', status: 'draft', counsel_review_ref: null, published_at: null },
        { kind: 'guidelines', status: 'draft', counsel_review_ref: null, published_at: null },
        { kind: 'privacy', status: 'draft', counsel_review_ref: null, published_at: null },
        { kind: 'terms', status: 'draft', counsel_review_ref: null, published_at: null },
      ]);
    });
  });

  test('a draft without a counsel reference cannot be published (ck_legal_counsel_ref)', async () => {
    // The placeholders carry no reference, so they stay drafts: the check refuses a published
    // Terms row without one (OD-10). The content workflow also refuses draft -> published.
    await rolledBack(async (tx) => {
      const doc = LEGAL_DRAFTS[0]!;
      await expect(
        tx`INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md,
                                        status, published_at)
           VALUES ('terms', '0.1', 'en', ${doc.title}, ${doc.shortVersionMd}, ${doc.bodyMd},
                   'published', now())`,
      ).rejects.toThrow(/ck_legal_counsel_ref/);
    });
  });

  test('databaseEnv reads app_env(): development when unset, production when set', async () => {
    await rolledBack(async (tx) => {
      await tx`SET LOCAL app.env = ''`;
      expect(await databaseEnv(tx)).toBe('development');
      await tx`SET LOCAL app.env = 'production'`;
      expect(await databaseEnv(tx)).toBe('production');
    });
  });
});
