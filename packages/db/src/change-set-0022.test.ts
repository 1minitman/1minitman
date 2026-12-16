import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0022_onboarding_purge_keeps_consents.sql (MOD-03-WRK-01; GAP-MOD03-21, owner
// 9 Dec 2026, option (b); TRX-141) on a real database, as the roles that use it: app_worker runs
// the purge, app_api must not. Every row written here is synthetic and rolled back.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  member: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  owner: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const member = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });
/** The migration login, which owns `consent_records` (and so the purge function). */
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await worker.end();
  await member.end();
  await admin.end();
  await owner.end();
});

type Tx = postgres.TransactionSql;

/**
 * Runs `run` in a transaction that is always rolled back; assertion failures still surface. It
 * holds the shared-tables lock: a purge deletes users, whose cascade into partitioned `messages`
 * must wait for partition DDL rather than deadlock with it (40P01). Tests that use it allow
 * 120 s: a worker suite can hold the lock for longer than bun's default 5 s.
 */
const rolledBack = async (sql: postgres.Sql, run: (tx: Tx) => Promise<void>) => {
  const rollback = new Error('rollback');
  await withSharedTablesLock(
    () =>
      sql
        .begin(async (tx) => {
          await run(tx);
          throw rollback;
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
        }),
    urls.worker,
  );
};

/** The statement must fail with this SQLSTATE (and this constraint, when given). */
const refused = async (query: PromiseLike<unknown>, code: string, constraint?: string) => {
  const error = await Promise.resolve(query).then(
    () => null,
    (reason: unknown) => reason as { code?: string; constraint_name?: string },
  );
  expect(error?.code).toBe(code);
  if (constraint) expect(error?.constraint_name).toBe(constraint);
};

/** Runs `query` inside a savepoint, so an expected failure leaves the transaction usable. */
const attempt = (tx: Tx, query: (sp: Tx) => PromiseLike<unknown>) =>
  tx.savepoint((sp) => query(sp as Tx));

const user = async (tx: Tx, status: 'onboarding' | 'active' = 'onboarding') => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`t-${randomUUID().slice(0, 12)}@example.test`}, 'Test',
            ${status}::account_status_t, ${status === 'onboarding' ? 6 : 8})
    RETURNING id`;
  return row!.id;
};

const consent = (tx: Tx, userId: string, kind: string) => tx`
  INSERT INTO consent_records (user_id, kind, action, version, screen_code)
  VALUES (${userId}, ${kind}::consent_kind_t, 'granted', 'v0.9', 'C5')`;

const digest = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

describe.skipIf(!ready)('migration 0022: the onboarding purge keeps consents', () => {
  test('a purged onboarding user is gone; their consents stay under one pseudonym and no user id', async () => {
    await rolledBack(worker, async (tx) => {
      const id = await user(tx);
      for (const kind of ['age_18', 'terms', 'privacy', 'guidelines']) await consent(tx, id, kind);
      const [device] = await tx<{ id: string }[]>`
        INSERT INTO devices (user_id, fingerprint_hash, platform)
        VALUES (${id}, ${digest()}, 'ios') RETURNING id`;
      await tx`
        INSERT INTO sessions (user_id, device_id, auth_method, absolute_expires_at, client_kind)
        VALUES (${id}, ${device!.id}, 'password', now() + interval '90 days', 'app')`;
      await tx`
        INSERT INTO login_attempts (user_id, identifier_hash, method, success)
        VALUES (${id}, ${digest()}, 'password', false)`;
      const before = await tx<
        { id: string }[]
      >`SELECT id FROM consent_records WHERE user_id = ${id}`;

      const [result] = await tx<{ kept: number }[]>`SELECT purge_onboarding_user(${id}) AS kept`;
      expect(result?.kept).toBe(4);

      expect(await tx`SELECT 1 FROM users WHERE id = ${id}`).toHaveLength(0);
      expect(await tx`SELECT 1 FROM devices WHERE user_id = ${id}`).toHaveLength(0);
      expect(await tx`SELECT 1 FROM sessions WHERE user_id = ${id}`).toHaveLength(0);
      // The sign-in trail stays for its own retention, no longer linked to the person.
      expect(await tx`SELECT 1 FROM login_attempts WHERE user_id = ${id}`).toHaveLength(0);
      const kept = await tx<{ user_id: string | null; subject_pseudonym: string }[]>`
        SELECT user_id, subject_pseudonym FROM consent_records
         WHERE id = ANY(${before.map((row) => row.id)}::uuid[])`;
      expect(kept).toHaveLength(4);
      expect(kept.every((row) => row.user_id === null)).toBe(true);
      expect(new Set(kept.map((row) => row.subject_pseudonym)).size).toBe(1);
      expect(kept[0]?.subject_pseudonym).not.toBe(id);
    });
  }, 120_000);

  test('two purged people get two different pseudonyms; a user with no consents keeps none', async () => {
    await rolledBack(worker, async (tx) => {
      const a = await user(tx);
      const b = await user(tx);
      const none = await user(tx);
      await consent(tx, a, 'terms');
      await consent(tx, b, 'terms');
      const ids = await tx<{ id: string }[]>`
        SELECT id FROM consent_records WHERE user_id = ANY(${[a, b]}::uuid[])`;
      await tx`SELECT purge_onboarding_user(${a}), purge_onboarding_user(${b})`;
      const [result] = await tx<{ kept: number }[]>`SELECT purge_onboarding_user(${none}) AS kept`;
      expect(result?.kept).toBe(0);
      const pseudonyms = await tx<{ subject_pseudonym: string }[]>`
        SELECT subject_pseudonym FROM consent_records WHERE id = ANY(${ids.map((r) => r.id)}::uuid[])`;
      expect(new Set(pseudonyms.map((row) => row.subject_pseudonym)).size).toBe(2);
    });
  }, 120_000);

  test('refused: an account that finished onboarding, and an id that is no account', async () => {
    await rolledBack(worker, async (tx) => {
      const active = await user(tx, 'active');
      await consent(tx, active, 'terms');
      await refused(
        attempt(tx, (sp) => sp`SELECT purge_onboarding_user(${active})`),
        '55000',
      );
      await refused(
        attempt(tx, (sp) => sp`SELECT purge_onboarding_user(${randomUUID()})`),
        'P0002',
      );
      expect(await tx`SELECT 1 FROM users WHERE id = ${active}`).toHaveLength(1);
      expect(await tx`SELECT 1 FROM consent_records WHERE user_id = ${active}`).toHaveLength(1);
    });
  }, 120_000);

  test('app_worker cannot change the ledger itself, not even to pseudonymise a row', async () => {
    await rolledBack(worker, async (tx) => {
      const id = await user(tx);
      await consent(tx, id, 'terms');
      await refused(
        attempt(tx, (sp) => sp`UPDATE consent_records SET version = 'v1' WHERE user_id = ${id}`),
        '42501',
      );
      await refused(
        attempt(
          tx,
          (
            sp,
          ) => sp`UPDATE consent_records SET user_id = NULL, subject_pseudonym = gen_random_uuid()
                      WHERE user_id = ${id}`,
        ),
        '42501',
      );
      await refused(
        attempt(tx, (sp) => sp`DELETE FROM consent_records WHERE user_id = ${id}`),
        '42501',
      );
      // Deleting the user directly would strip the consents' subject: refused, since 0108 (P-0500) by
      // the foreign key itself (RESTRICT, 23503) before the ledger's trigger is reached.
      await refused(
        attempt(tx, (sp) => sp`DELETE FROM users WHERE id = ${id}`),
        '23503',
      );
      expect(await tx`SELECT 1 FROM consent_records WHERE user_id = ${id}`).toHaveLength(1);
    });
  }, 120_000);

  test('a pseudonymised row stays append-only', async () => {
    await rolledBack(worker, async (tx) => {
      const id = await user(tx);
      await consent(tx, id, 'terms');
      const [row] = await tx<
        { id: string }[]
      >`SELECT id FROM consent_records WHERE user_id = ${id}`;
      await tx`SELECT purge_onboarding_user(${id})`;
      await refused(
        attempt(
          tx,
          (sp) => sp`UPDATE consent_records SET subject_pseudonym = gen_random_uuid()
                                WHERE id = ${row!.id}`,
        ),
        '42501',
      );
      await refused(
        attempt(tx, (sp) => sp`DELETE FROM consent_records WHERE id = ${row!.id}`),
        '42501',
      );
    });
  }, 120_000);

  test('a row needs exactly one subject: a user id or a pseudonym', async () => {
    await rolledBack(worker, async (tx) => {
      const id = await user(tx);
      await refused(
        attempt(
          tx,
          (sp) => sp`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
                     VALUES (NULL, 'terms', 'granted', 'v0.9', 'C5')`,
        ),
        '23514',
        'ck_consent_subject',
      );
      await refused(
        attempt(
          tx,
          (sp) => sp`INSERT INTO consent_records (user_id, subject_pseudonym, kind, action, version,
                                                  screen_code)
                     VALUES (${id}, gen_random_uuid(), 'terms', 'granted', 'v0.9', 'C5')`,
        ),
        '23514',
        'ck_consent_subject',
      );
    });
  }, 120_000);

  test('the member API cannot run the purge', async () => {
    await refused(member`SELECT purge_onboarding_user(${randomUUID()})`, '42501');
  });

  test('the trigger allows the pseudonymisation to the table owner only, and only that change', async () => {
    // Not the owner, even with UPDATE on the table (which no application role has) and past RLS:
    // a role made for this transaction only, so the trigger itself is what refuses.
    await rolledBack(owner, async (tx) => {
      const id = await user(tx);
      await consent(tx, id, 'terms');
      const role = `t_consent_${randomUUID().slice(0, 8)}`;
      await tx.unsafe(`CREATE ROLE ${role} NOLOGIN BYPASSRLS`);
      await tx.unsafe(`GRANT SELECT, UPDATE ON consent_records TO ${role}`);
      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      const error = await attempt(
        tx,
        (sp) => sp`UPDATE consent_records SET user_id = NULL, subject_pseudonym = gen_random_uuid()
                    WHERE user_id = ${id}`,
      ).then(
        () => null,
        (reason: unknown) => reason as { code?: string; message?: string },
      );
      expect(error?.code).toBe('42501');
      expect(error?.message).toContain('append-only');
      await tx.unsafe('RESET ROLE');
    });
    await rolledBack(owner, async (tx) => {
      const id = await user(tx);
      await consent(tx, id, 'terms');
      // The owner, changing anything besides the subject: refused.
      await refused(
        attempt(
          tx,
          (sp) => sp`UPDATE consent_records
                        SET user_id = NULL, subject_pseudonym = gen_random_uuid(), version = 'v1'
                      WHERE user_id = ${id}`,
        ),
        '42501',
      );
      // The owner, clearing the subject without a pseudonym: refused.
      await refused(
        attempt(tx, (sp) => sp`UPDATE consent_records SET user_id = NULL WHERE user_id = ${id}`),
        '42501',
      );
      // The owner, exactly the pseudonymisation: allowed (what purge_onboarding_user does).
      const done = await tx`
        UPDATE consent_records SET user_id = NULL, subject_pseudonym = gen_random_uuid()
         WHERE user_id = ${id} RETURNING id`;
      expect(done).toHaveLength(1);
    });
  }, 120_000);
});
