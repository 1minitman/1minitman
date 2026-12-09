import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase } from './client';
import { databaseReady } from './test-env';
import { withAdminTx } from './transactions';

// MOD-02 rules 19 and 22 in the database itself (MOD-02-QA-01a): the checks hold whatever the API
// does. Rows written here are synthetic and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)("MOD-02's rules in the database", () => {
  const database = createDatabase({
    url: url ?? '',
    surface: 'admin',
    appEnv: 'staging',
    max: 2,
    applicationName: 'db-tests',
  });
  afterAll(async () => {
    await database.close();
  });

  /** Runs one statement in a rolled-back transaction: 'ok', or the error's code and constraint. */
  const outcome = async (statement: ReturnType<typeof sql>): Promise<string> => {
    const rollback = new Error('rollback');
    try {
      await withAdminTx(database, async (tx) => {
        await tx.execute(statement);
        throw rollback;
      });
    } catch (error) {
      if (error === rollback) return 'ok';
      for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
        const { code, constraint_name: constraint } = e as {
          code?: string;
          constraint_name?: string;
        };
        if (code) return constraint ? `${code} ${constraint}` : code;
      }
      throw error;
    }
    return 'ok';
  };

  const run = crypto.randomUUID().slice(0, 8);
  const key = `test.rule19_${run}`;

  test('rule 19: the database refuses a translation reviewed by its last editor', async () => {
    // Two synthetic admins, made and dropped with the row in one rolled-back statement.
    const insert = (reviewer: 'editor' | 'other') =>
      outcome(sql`
        WITH admins AS (
          INSERT INTO admin_users (email, full_name, display_name, status, password_hash,
                                   password_set_at)
          VALUES (${`rule19.editor.${run}@1minit.com`}, 'Synthetic Editor', 'editor', 'active',
                  'synthetic-not-a-real-hash', now()),
                 (${`rule19.other.${run}@1minit.com`}, 'Synthetic Reviewer', 'other', 'active',
                  'synthetic-not-a-real-hash', now())
          RETURNING id, display_name)
        INSERT INTO i18n_strings (key, locale, value, status, updated_by, reviewed_by, reviewed_at)
        SELECT ${key}, 'fr', 'Bonjour', 'reviewed', e.id, r.id, now()
          FROM admins e, admins r
         WHERE e.display_name = 'editor' AND r.display_name = ${reviewer}`);
    expect([await insert('editor'), await insert('other')]).toEqual([
      '23514 i18n_review_not_editor',
      'ok',
    ]);
  });

  test('rule 22: only en, pcm and fr are app locales (app_locale)', async () => {
    const results = [];
    for (const locale of ['en', 'pcm', 'fr', 'de', 'EN', 'yo']) {
      results.push(
        await outcome(sql`
          INSERT INTO i18n_strings (key, locale, value) VALUES (${key}, ${locale}, 'x')`),
      );
    }
    const refused = '23514 app_locale_check';
    expect(results).toEqual(['ok', 'ok', 'ok', refused, refused, refused]);
  });
});
