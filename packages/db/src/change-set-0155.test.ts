import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0155_app_api_cms_grants.sql and its lines in roles/roles.sql (P-0556, TRX-341,
// GAP-MOD15-18) on a real database, as each login: the member and public API (app_api) writes no
// CMS table and reads none but content_revisions, where row-level security shows it only publish
// snapshots of published help articles; the admin API (app_admin_api) and the worker (app_worker)
// keep their access. Every attempt runs in a transaction that is rolled back. Revisions cannot be
// deleted (trg_revisions_immutable), so the policy is read as app_api inside the migration role's
// rolled-back transaction (SET LOCAL ROLE), as app-env.test.ts does.

const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });

/** The CMS tables app_api may not touch, and the drafts queue view. */
const DENIED = [
  'site_pages',
  'site_page_sections',
  'site_blocks',
  'media_library',
  'redirects',
  'cms_publish_runs',
  'faqs',
  'stories',
  'story_consents',
  'careers_jobs',
  'job_applications',
  'investor_documents',
  'investor_document_grants',
  'press_items',
  'journal_articles',
  'journal_categories',
  'journal_authors',
  'waitlist_entries',
  'web_redirects_daily',
  'v_content_queue',
] as const;
/** The revisions the policy test writes, as `entity:kind:status`, in (entity, version) order. */
const ALL_FIXTURES = [
  'help_articles:publish:published',
  'help_articles:save:draft',
  'help_articles:save:published',
  'help_articles:publish:approved',
  'investor_documents:publish:published',
] as const;
/** Every CMS relation: the denied ones and content_revisions. */
const CMS_RELATIONS = [...DENIED, 'content_revisions'] as const;

class Rollback extends Error {}

/** Runs `body` on `sql` and rolls back; answers 'ok' or the SQLSTATE of the refusal. */
const attempt = async (
  sql: postgres.Sql,
  body: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<string> => {
  try {
    await sql.begin(async (tx) => {
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
  return 'ok';
};

const read = (sql: postgres.Sql, relation: string) =>
  attempt(sql, (tx) => tx`SELECT 1 FROM ${tx(relation)} LIMIT 1`);

afterAll(async () => {
  await Promise.all([owner.end(), api.end(), admin.end(), worker.end()]);
});

describe.skipIf(!ready)('migration 0155: the member API has no CMS access', () => {
  test('app_api: permission denied reading job_applications', async () => {
    expect(await read(api, 'job_applications')).toBe('42501');
  });

  test('app_api: permission denied reading every CMS table but content_revisions, and the queue', async () => {
    for (const relation of DENIED) {
      expect({ relation, result: await read(api, relation) }).toEqual({
        relation,
        result: '42501',
      });
    }
  });

  test('app_api: permission denied writing a CMS row', async () => {
    expect(
      await attempt(
        api,
        (tx) => tx`INSERT INTO faqs (question, answer_md) VALUES ('Synthetic question?', 'Answer')`,
      ),
    ).toBe('42501');
    expect(await attempt(api, (tx) => tx`UPDATE site_pages SET title = title WHERE false`)).toBe(
      '42501',
    );
    expect(await attempt(api, (tx) => tx`DELETE FROM redirects WHERE false`)).toBe('42501');
    expect(
      await attempt(
        api,
        (tx) => tx`
          INSERT INTO content_revisions (entity_type, entity_id, version, kind, data)
          VALUES ('help_articles', 'synthetic', 1, 'save', '{}'::jsonb)`,
      ),
    ).toBe('42501');
  });

  test('the admin API and the worker still read every CMS table and the queue', async () => {
    for (const relation of CMS_RELATIONS) {
      expect({
        relation,
        admin: await read(admin, relation),
        worker: await read(worker, relation),
      }).toEqual({ relation, admin: 'ok', worker: 'ok' });
    }
  });

  test('the admin API still writes a CMS row', async () => {
    expect(
      await attempt(
        admin,
        (tx) => tx`INSERT INTO faqs (question, answer_md) VALUES ('Synthetic question?', 'Answer')`,
      ),
    ).toBe('ok');
  });

  test('content_revisions: app_api sees only published publish snapshots of help articles', async () => {
    const run = crypto.randomUUID();
    const seen: Record<string, string[]> = {};
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO content_revisions (entity_type, entity_id, version, kind, status, data)
          VALUES ('help_articles', ${`help-${run}`}, 1, 'publish', 'published', '{}'::jsonb),
                 ('help_articles', ${`help-${run}`}, 2, 'save', 'draft', '{}'::jsonb),
                 ('help_articles', ${`help-${run}`}, 3, 'save', 'published', '{}'::jsonb),
                 ('help_articles', ${`help-${run}`}, 4, 'publish', 'approved', '{}'::jsonb),
                 ('investor_documents', ${`investor-${run}`}, 1, 'publish', 'published', '{}'::jsonb)`;
        for (const role of ['app_api', 'app_admin_api', 'app_worker']) {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          const rows = await tx<{ entity_type: string; kind: string; status: string }[]>`
            SELECT entity_type, kind, status FROM content_revisions
             WHERE entity_id IN (${`help-${run}`}, ${`investor-${run}`})
             ORDER BY entity_type, version`;
          seen[role] = rows.map((row) => `${row.entity_type}:${row.kind}:${row.status}`);
          await tx.unsafe('RESET ROLE');
        }
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(seen).toEqual({
      app_api: ['help_articles:publish:published'],
      app_admin_api: [...ALL_FIXTURES],
      app_worker: [...ALL_FIXTURES],
    });
  });

  test('app_api holds no privilege on the CMS relations but SELECT on content_revisions', async () => {
    const privileges = [
      'SELECT',
      'INSERT',
      'UPDATE',
      'DELETE',
      'TRUNCATE',
      'REFERENCES',
      'TRIGGER',
    ];
    const held: string[] = [];
    for (const relation of CMS_RELATIONS) {
      for (const privilege of privileges) {
        const [row] = await admin<{ held: boolean }[]>`
          SELECT has_table_privilege('app_api', ${relation}, ${privilege}) AS held`;
        if (row!.held) held.push(`${relation}:${privilege}`);
      }
    }
    expect(held).toEqual(['content_revisions:SELECT']);
  });

  // #550 review: roles.sql runs on every deploy, so it makes the policy only where it is missing;
  // a migration that widened its clause keeps it. Owner transactions, rolled back.
  const rolesBlock = (() => {
    const file = readFileSync(new URL('../roles/roles.sql', import.meta.url), 'utf8');
    const start = file.indexOf('DO $$', file.indexOf('-- Its row-level policy names app_api'));
    return file.slice(start, file.indexOf('END $$;', start) + 'END $$;'.length);
  })();
  const clause = async (tx: postgres.TransactionSql) => {
    const [row] = await tx<{ qual: string }[]>`
      SELECT qual FROM pg_policies WHERE tablename = 'content_revisions'
         AND policyname = 'content_revisions_public_read'`;
    return row?.qual ?? null;
  };

  test('a roles run keeps a policy a later migration widened, and makes a missing one', async () => {
    expect(rolesBlock).toContain('IF NOT EXISTS');
    const seen: (string | null)[] = [];
    await owner
      .begin(async (tx) => {
        await tx.unsafe(`ALTER POLICY content_revisions_public_read ON content_revisions
          USING (kind = 'publish' AND status = 'published'
                 AND entity_type IN ('help_articles', 'faqs'))`);
        await tx.unsafe(rolesBlock);
        seen.push(await clause(tx));
        await tx.unsafe('DROP POLICY content_revisions_public_read ON content_revisions');
        await tx.unsafe(rolesBlock);
        seen.push(await clause(tx));
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(seen[0]).toContain('faqs');
    expect(seen[1]).toContain('help_articles');
    expect(seen[1]).not.toContain('faqs');
  });
});
