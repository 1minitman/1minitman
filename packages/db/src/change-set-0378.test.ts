import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0378_notification_copy_locale.sql (P-1420, TRX-1195; GAP-MOD11-15; MOD-11
// rule 14's "marked" half): `notifications.copy_locale`, the locale a delivered row's copy was
// written in, nullable and of the app's locale type, with its comment; and the header's down step
// runs. The worker's suites prove what `notifications.deliver` writes into it. Writes run as the
// owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0378: notifications.copy_locale', () => {
  test('a nullable column of the app_locale domain, with its comment', async () => {
    const [column] = await owner<
      { domain: string | null; nullable: string; default: string | null; comment: string | null }[]
    >`
      SELECT c.domain_name AS domain, c.is_nullable AS nullable, c.column_default AS default,
             col_description('notifications'::regclass, c.ordinal_position::int) AS comment
        FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = 'notifications'
         AND c.column_name = 'copy_locale'`;
    // app_locale is a domain over text (the baseline), as `notifications.locale` is.
    expect(column).toMatchObject({ domain: 'app_locale', nullable: 'YES', default: null });
    expect(column?.comment).toContain('P-1420');
    expect(column?.comment).toContain('PII: none');
  });

  test('the column takes a locale and refuses anything else; the down step drops it', async () => {
    const outcome = await owner
      .begin(async (tx) => {
        const [type] = await tx<{ ok: boolean }[]>`SELECT 'pcm'::app_locale IS NOT NULL AS ok`;
        const refused = await tx
          .savepoint((sp) => sp`SELECT 'xx'::app_locale`)
          .then(
            () => false,
            () => true,
          );
        await tx`ALTER TABLE notifications DROP COLUMN copy_locale`;
        const [left] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'notifications' AND column_name = 'copy_locale'`;
        throw Object.assign(new Rollback(), {
          result: { pcm: type?.ok, refused, after_down: left?.n },
        });
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return (error as Rollback & { result: unknown }).result;
        throw error;
      });
    expect(outcome).toEqual({ pcm: true, refused: true, after_down: 0 });
  });
});
