import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady, TEST_COUNTRY_CODES } from './test-env';

// Proves migration 0108_erasure_fk_conflicts.sql (MOD-16-DB-followup-erasure-fk-conflicts, P-0500,
// TRX-288): the foreign keys of built tables that a deletion could not follow now either refuse
// it up front (RESTRICT, 23503), check at the end of the statement (NO ACTION), or let it through
// with the rule moved to write time. Every case runs as the owner in a transaction rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async (fn: (tx: Tx) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

const state = async (tx: Tx, run: (sp: Tx) => PromiseLike<unknown>) => {
  try {
    await tx.savepoint((sp) => run(sp as Tx));
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const member = async (tx: Tx, status = 'active') => {
  const id = crypto.randomUUID();
  await tx`INSERT INTO users (id, email, first_name, status)
           VALUES (${id}, ${`f0108-${id}@example.invalid`}, 'Synthetic', ${status}::account_status_t)`;
  return id;
};

const admin = async (tx: Tx) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`a0108-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  return row!.id;
};

const approval = async (tx: Tx) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
    VALUES ((SELECT key FROM admin_permissions ORDER BY key LIMIT 1), 'test.0108', 'test',
            'Synthetic approval', ${await admin(tx)})
    RETURNING id::text`;
  return row!.id;
};

const onDelete = async (tx: Tx, name: string) => {
  const [row] = await tx<{ d: string; validated: boolean }[]>`
    SELECT confdeltype AS d, convalidated AS validated FROM pg_constraint WHERE conname = ${name}`;
  return row;
};

describe.skipIf(!ready)('migration 0108: deletions the built tables can follow', () => {
  test('MOD-03: a member with consent rows is refused up front; the onboarding purge still works', async () => {
    await rolledBack(async (tx) => {
      const id = await member(tx);
      await tx`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
               VALUES (${id}, 'terms', 'granted', 'v1', 'C5')`;
      expect(await state(tx, (sp) => sp`DELETE FROM users WHERE id = ${id}`)).toBe('23503');
      expect(await onDelete(tx, 'consent_records_user_id_fkey')).toEqual({
        d: 'r',
        validated: true,
      });
      const onboarding = await member(tx, 'onboarding');
      await tx`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
               VALUES (${onboarding}, 'terms', 'granted', 'v1', 'C5')`;
      expect(await state(tx, (sp) => sp`SELECT purge_onboarding_user(${onboarding})`)).toBe('ok');
      const [kept] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM consent_records
         WHERE user_id IS NULL AND subject_pseudonym IS NOT NULL AND version = 'v1'
           AND created_at >= now()`;
      expect(kept!.n).toBeGreaterThanOrEqual(1);
    });
  });

  test("MOD-02: the admin who verified a country's emergency number cannot be deleted", async () => {
    await rolledBack(async (tx) => {
      const verifier = await admin(tx);
      await tx`INSERT INTO countries (iso2, name_key, dial_code, emergency_number,
                                      emergency_number_verified_by, emergency_number_verified_at)
               VALUES (${TEST_COUNTRY_CODES[0]!}, 'country.test', '+999', '112', ${verifier}, now())
               ON CONFLICT (iso2) DO UPDATE SET emergency_number = '112',
                 emergency_number_verified_by = ${verifier}, emergency_number_verified_at = now()`;
      expect(await state(tx, (sp) => sp`DELETE FROM admin_users WHERE id = ${verifier}`)).toBe(
        '23503',
      );
    });
  });

  test('MOD-11: the approval of a sent broadcast or a published announcement cannot be deleted', async () => {
    await rolledBack(async (tx) => {
      const sent = await approval(tx);
      await tx`INSERT INTO broadcast_campaigns (name, category_key, channels, audience, content, status, sent_at,
                                               approval_id)
               VALUES ('Synthetic', (SELECT key FROM notification_categories ORDER BY key LIMIT 1),
                       '{push}', '{}', '{}', 'sent', now(), ${sent})`;
      expect(await state(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${sent}`)).toBe(
        '23503',
      );
      const published = await approval(tx);
      await tx`INSERT INTO in_app_announcements (title_key, body_key, placement, starts_at, status, approval_id)
               VALUES ('t', 'b', '{inbox}', now(), 'published', ${published})`;
      expect(await state(tx, (sp) => sp`DELETE FROM admin_approvals WHERE id = ${published}`)).toBe(
        '23503',
      );
    });
  });

  test('MOD-11: a broadcast with outbox rows cannot be deleted', async () => {
    await rolledBack(async (tx) => {
      const id = await member(tx);
      const [campaign] = await tx<{ id: string }[]>`
        INSERT INTO broadcast_campaigns (name, category_key, channels, audience, content)
        VALUES ('Synthetic', (SELECT key FROM notification_categories ORDER BY key LIMIT 1),
                '{push}', '{}', '{}')
        RETURNING id::text`;
      await tx`INSERT INTO notifications (user_id, broadcast_id, channel, locale)
               VALUES (${id}, ${campaign!.id}, 'push', 'en')`;
      expect(
        await state(tx, (sp) => sp`DELETE FROM broadcast_campaigns WHERE id = ${campaign!.id}`),
      ).toBe('23503');
    });
  });

  test("MOD-08: a member's erasure takes their open match conversation; a match alone is still held", async () => {
    await rolledBack(async (tx) => {
      const [a, b] = [await member(tx), await member(tx)];
      const [low, high] = a < b ? [a, b] : [b, a];
      const match = async () => {
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
          VALUES (${low}, ${high}, 'match', now() + interval '1 day') RETURNING id::text`;
        await tx`INSERT INTO conversations (kind, user_a, user_b, match_id)
                 VALUES ('match', ${low}, ${high}, ${row!.id})`;
        return row!.id;
      };
      const held = await match();
      expect(await state(tx, (sp) => sp`DELETE FROM matches WHERE id = ${held}`)).toBe('23503');
      expect(await state(tx, (sp) => sp`DELETE FROM users WHERE id = ${a}`)).toBe('ok');
      expect((await onDelete(tx, 'conversations_match_id_fkey'))!.d).toBe('a');
    });
  });

  test('MOD-06: a completed reverification outlives its application; completing one still names it', async () => {
    await rolledBack(async (tx) => {
      const [id, by] = [await member(tx), await admin(tx)];
      const [application] = await tx<{ id: string }[]>`
        INSERT INTO badge_applications (user_id) VALUES (${id}) RETURNING id::text`;
      const [request] = await tx<{ id: string }[]>`
        INSERT INTO reverification_requests (user_id, requested_by, reason_code)
        VALUES (${id}, ${by}, 'test_reason') RETURNING id::text`;
      expect(
        await state(
          tx,
          (sp) => sp`UPDATE reverification_requests SET status = 'completed', completed_at = now()
                                    WHERE id = ${request!.id}`,
        ),
      ).toBe('23514');
      await tx`UPDATE reverification_requests
                  SET status = 'completed', completed_at = now(), badge_application_id = ${application!.id}
                WHERE id = ${request!.id}`;
      expect(
        await state(tx, (sp) => sp`DELETE FROM badge_applications WHERE id = ${application!.id}`),
      ).toBe('ok');
      const [row] = await tx<{ status: string; app: string | null }[]>`
        SELECT status, badge_application_id::text AS app FROM reverification_requests WHERE id = ${request!.id}`;
      expect(row).toEqual({ status: 'completed', app: null });
      expect(
        await state(
          tx,
          (
            sp,
          ) => sp`INSERT INTO reverification_requests (user_id, requested_by, reason_code, status, completed_at)
                                    VALUES (${id}, ${by}, 'test_reason', 'completed', now())`,
        ),
      ).toBe('23514');
      expect(
        await state(
          tx,
          (sp) =>
            sp`UPDATE reverification_requests SET completed_at = NULL WHERE id = ${request!.id}`,
        ),
      ).toBe('23514');
    });
  });
});
