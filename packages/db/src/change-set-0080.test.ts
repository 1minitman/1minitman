import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0080_access_medium_lows.sql and its grants in roles/roles.sql (P-0462,
// TRX-253) on a real database, one item at a time, as the login each rule is about: the member
// API (app_api, with a member context) and the admin API (app_admin_api). Every attempt runs in a
// transaction that is rolled back, so nothing is kept; the two synthetic members are removed after.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
const admin = postgres(urls.admin ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let me = '';
let other = '';

class Rollback extends Error {}

/**
 * Runs `body` as the member `as` (or with no member context) and rolls back. Answers 'ok', or the
 * SQLSTATE of the refusal.
 */
const attempt = async (
  sql: postgres.Sql,
  as: string | null,
  body: (tx: postgres.TransactionSql) => Promise<unknown>,
  env?: string,
): Promise<string> => {
  try {
    await sql.begin(async (tx) => {
      if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
      if (env) await tx`SELECT set_config('app.env', ${env}, true)`;
      await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
  return 'ok';
};

describe.skipIf(!ready)('migration 0080: member and admin access', () => {
  beforeAll(async () => {
    const rows = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`acc.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10),
             (${`acc.${run}.2@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`;
    [me, other] = rows.map((r) => r.id) as [string, string];
  });
  afterAll(async () => {
    await owner`DELETE FROM users WHERE email LIKE ${`acc.${run}.%`}`;
    await Promise.all([owner.end(), api.end(), admin.end()]);
  });

  test('M1: a member files an export request in its first state and reads only its own', async () => {
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`INSERT INTO data_export_requests (user_id) VALUES (${me}::uuid)`,
      ),
    ).toBe('ok');
    // Not in another state, not with a storage key, never for someone else.
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`INSERT INTO data_export_requests (user_id, status) VALUES (${me}::uuid, 'ready')`,
      ),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`INSERT INTO data_export_requests (user_id) VALUES (${other}::uuid)`,
      ),
    ).toBe('42501');
    // No member update or delete.
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO data_export_requests (user_id) VALUES (${me}::uuid) RETURNING id::text AS id`;
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE data_export_requests SET storage_key = 'x' WHERE id = ${row!.id}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`DELETE FROM data_export_requests WHERE id = ${row!.id}::uuid`,
      ),
    ).toBe('42501');
    let seen = -1;
    await attempt(api, other, async (tx) => {
      seen = (await tx`SELECT id FROM data_export_requests WHERE user_id = ${me}::uuid`).length;
    });
    expect(seen).toBe(0);
    // No insert reaches these clauses today: roles.sql grants app_api INSERT on
    // data_export_requests only (user_id, requested_on, privacy_request_id), so `status` and
    // `storage_key` are refused (42501) before the policy runs. The policy keeps the first state on
    // its own all the same, so a grant widened later could still not file a ready export.
    const [policy] = await owner<{ check: string }[]>`
      SELECT with_check AS check FROM pg_policies
       WHERE tablename = 'data_export_requests' AND policyname = 'exports_member_request'`;
    expect(policy!.check).toContain(`status = 'requested'`);
    expect(policy!.check).toContain('storage_key IS NULL');
  });

  test('M2: v_current_consents shows a member only its own consents', async () => {
    // One rolled-back member transaction: the consent is recorded as `me` (consents are kept for
    // good, so none is left behind), then read through the view as each member.
    let own = -1;
    let others = -1;
    await attempt(api, me, async (tx) => {
      await tx`INSERT INTO consent_records (user_id, kind, action, version, screen_code)
               VALUES (${me}::uuid, 'analytics', 'granted', '1.0', 'TEST')`;
      own = (await tx`SELECT 1 FROM v_current_consents WHERE user_id = ${me}::uuid`).length;
      await tx`SELECT set_config('app.user_id', ${other}, true)`;
      others = (await tx`SELECT 1 FROM v_current_consents WHERE user_id = ${me}::uuid`).length;
    });
    expect(own).toBeGreaterThan(0);
    expect(others).toBe(0);
  });

  test('M5: a trusted contact is added waiting for its opt-in; its state is not the member’s to set', async () => {
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`INSERT INTO trusted_contacts (user_id, name, phone, channel)
           VALUES (${me}::uuid, 'Friend', '+2348000000000', 'sms')`,
      ),
    ).toBe('ok');
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opted_in_at)
           VALUES (${me}::uuid, 'Friend', '+2348000000000', 'sms', 'active', now())`,
      ),
    ).toBe('42501');
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO trusted_contacts (user_id, name, phone, channel)
      VALUES (${me}::uuid, 'Friend', '+2348000000001', 'sms') RETURNING id::text AS id`;
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`UPDATE trusted_contacts SET name = 'Best friend', removed_at = now() WHERE id = ${row!.id}::uuid`,
      ),
    ).toBe('ok');
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`UPDATE trusted_contacts SET status = 'active', opted_in_at = now() WHERE id = ${row!.id}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await attempt(api, me, (tx) => tx`DELETE FROM trusted_contacts WHERE id = ${row!.id}::uuid`),
    ).toBe('42501');
    // No insert reaches these clauses today: roles.sql grants app_api INSERT on trusted_contacts
    // only (user_id, name, phone, channel, relationship), so `status`, `opted_in_at`,
    // `opted_out_at` and `removed_at` are refused (42501) before the policy runs. The policy keeps
    // the waiting state on its own all the same, for a grant widened later.
    const [policy] = await owner<{ check: string }[]>`
      SELECT with_check AS check FROM pg_policies
       WHERE tablename = 'trusted_contacts' AND policyname = 'trusted_member_add'`;
    for (const clause of [
      `status = 'waiting_opt_in'`,
      'opted_in_at IS NULL',
      'opted_out_at IS NULL',
      'removed_at IS NULL',
    ]) {
      expect(policy!.check).toContain(clause);
    }
  });

  test('M6: the admin API reads these tables but none of their secret columns', async () => {
    for (const [table, secret] of [
      ['password_credentials', 'password_hash'],
      ['refresh_tokens', 'token_hash'],
      ['otp_challenges', 'code_hash'],
      ['push_tokens', 'token'],
      ['payment_methods', 'provider_token_ref'],
    ] as const) {
      expect(
        await attempt(admin, null, (tx) => tx`SELECT ${tx(secret)} FROM ${tx(table)} LIMIT 1`),
      ).toBe('42501');
      expect(await attempt(admin, null, (tx) => tx`SELECT count(*) FROM ${tx(table)}`)).toBe('ok');
    }
    expect(
      await attempt(
        admin,
        null,
        (tx) => tx`SELECT id, user_id, is_active FROM push_tokens LIMIT 1`,
      ),
    ).toBe('ok');
  });

  test('M6: the admin API reads every column of these tables except the secret ones (P-0591)', async () => {
    const secrets: Record<string, readonly string[]> = {
      password_credentials: ['password_hash'],
      refresh_tokens: ['token_hash'],
      otp_challenges: ['code_hash'],
      push_tokens: ['token'],
      payment_methods: ['provider_token_ref'],
    };
    const rows = await owner<{ table: string; column: string; readable: boolean }[]>`
      SELECT c.table_name AS table, c.column_name AS column,
             has_column_privilege('app_admin_api', c.table_name::regclass, c.column_name, 'SELECT')
               AS readable
        FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = ANY(${Object.keys(secrets)})
       ORDER BY 1, 2`;
    const wrong = rows
      .filter((r) => r.readable === (secrets[r.table] ?? []).includes(r.column))
      .map((r) => `${r.table}.${r.column}: ${r.readable ? 'readable' : 'not readable'}`);
    expect(wrong).toEqual([]);
    // The card's last four digits, for the A19 billing views, and never the provider token.
    expect(
      await attempt(admin, null, (tx) => tx`SELECT card_last4 FROM payment_methods LIMIT 1`),
    ).toBe('ok');
    expect(
      await attempt(
        admin,
        null,
        (tx) => tx`SELECT provider_token_ref FROM payment_methods LIMIT 1`,
      ),
    ).toBe('42501');
  });

  test('M6: the admin API reads a push token’s last four characters, kept by the table', async () => {
    const member = me;
    const token = `ExponentPushToken[${crypto.randomUUID()}]`;
    await owner.begin(async (tx) => {
      await tx`
        INSERT INTO push_tokens (user_id, token, platform)
        VALUES (${member}::uuid, ${token}, 'ios'), (${member}::uuid, ${`ab${run}`.slice(0, 4)}, 'android')`;
    });
    const rows = await admin<{ token_last4: string }[]>`
      SELECT token_last4 FROM push_tokens WHERE user_id = ${member}::uuid ORDER BY token_last4 DESC`;
    expect(rows.map((r) => r.token_last4)).toEqual([token.slice(-4), '']);
    // Never the token itself: a token of four or fewer characters shows nothing.
    expect(rows.some((r) => r.token_last4 === token)).toBe(false);
    // Generated: nobody writes it.
    expect(
      await attempt(
        owner,
        null,
        (tx) => tx`UPDATE push_tokens SET token_last4 = 'x' WHERE user_id = ${member}::uuid`,
      ),
    ).toBe('428C9');
  });

  test('L2: partitions carry their parent’s table privileges, also when created later', async () => {
    // Partitions in `public` only: pg-boss partitions its own tables in `pgboss` once a worker has
    // run (pgboss.job_common), and those are not 0080's (see roles.sql).
    const mismatches = await owner<{ part: string; role: string; priv: string }[]>`
      SELECT i.inhrelid::regclass::text AS part, r.role, p.priv
        FROM pg_inherits i
        JOIN pg_partitioned_table pt ON pt.partrelid = i.inhparent
        CROSS JOIN unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r(role)
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(priv)
        JOIN pg_class parent ON parent.oid = i.inhparent
       WHERE parent.relnamespace = 'public'::regnamespace
         AND has_table_privilege(r.role, i.inhrelid, p.priv)
             <> (has_table_privilege(r.role, i.inhparent, p.priv)
                 AND NOT (parent.relrowsecurity AND r.role IN ('app_api', 'app_admin_api')))`;
    expect([...mismatches]).toEqual([]);
    // A partition of a table with row security is closed to the API roles: they read through the
    // parent, where the policies apply (messages, member words).
    const [messagesPart] = await owner<{ part: string | null }[]>`
      SELECT min(i.inhrelid::regclass::text) AS part FROM pg_inherits i
       WHERE i.inhparent = 'messages'::regclass`;
    if (messagesPart?.part) {
      const [open] = await owner<{ api: boolean; admin: boolean; worker: boolean }[]>`
        SELECT has_table_privilege('app_api', ${messagesPart.part}, 'SELECT') AS api,
               has_table_privilege('app_admin_api', ${messagesPart.part}, 'SELECT') AS admin,
               has_table_privilege('app_worker', ${messagesPart.part}, 'SELECT') AS worker`;
      expect(open).toEqual({ api: false, admin: false, worker: true });
    }
    // A partition made now by ensure_monthly_partitions() opens no further than its parent.
    const [made] = await owner<{ part: string }[]>`
      SELECT 'admin_audit_log_p' || to_char(date_trunc('month', now()) + interval '30 months', 'YYYYMM') AS part`;
    try {
      await owner`SELECT ensure_monthly_partitions('admin_audit_log', (now() + interval '30 months')::date, 1)`;
      const [privs] = await owner<{ upd: boolean; del: boolean; sel: boolean }[]>`
        SELECT has_table_privilege('app_admin_api', ${made!.part}, 'UPDATE') AS upd,
               has_table_privilege('app_admin_api', ${made!.part}, 'DELETE') AS del,
               has_table_privilege('app_admin_api', ${made!.part}, 'SELECT') AS sel`;
      expect(privs).toEqual({ upd: false, del: false, sel: true });
    } finally {
      await owner`DROP TABLE IF EXISTS ${owner(made!.part)}`;
    }
    // And a new partition of messages is closed to the API roles too. Made and checked in one
    // transaction that is rolled back: a messages partition has dependants and is not dropped.
    let msgPrivs: { api: boolean; worker: boolean } | undefined;
    try {
      await owner.begin(async (tx) => {
        const [madeMsg] = await tx<{ part: string }[]>`
          SELECT 'messages_p' || to_char(date_trunc('month', now()) + interval '30 months', 'YYYYMM') AS part`;
        await tx`SELECT ensure_monthly_partitions('messages', (now() + interval '30 months')::date, 1)`;
        [msgPrivs] = await tx<{ api: boolean; worker: boolean }[]>`
          SELECT has_table_privilege('app_api', ${madeMsg!.part}, 'SELECT') AS api,
                 has_table_privilege('app_worker', ${madeMsg!.part}, 'SELECT') AS worker`;
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(msgPrivs).toEqual({ api: false, worker: true });
  });

  test('L3: the member API takes no audit chain numbers', async () => {
    expect(await attempt(api, null, (tx) => tx`SELECT nextval('admin_audit_chain_seq')`)).toBe(
      '42501',
    );
  });

  test('L4: no app role writes spatial_ref_sys', async () => {
    for (const sql of [api, admin]) {
      expect(
        await attempt(
          sql,
          null,
          (tx) => tx`UPDATE spatial_ref_sys SET auth_name = auth_name WHERE srid = 4326`,
        ),
      ).toBe('42501');
    }
  });

  test('L5: v_member_entitlements runs with the caller’s rights and still answers', async () => {
    const [view] = await owner<{ options: string[] | null }[]>`
      SELECT reloptions AS options FROM pg_class WHERE relname = 'v_member_entitlements'`;
    expect(view?.options ?? []).toContain('security_invoker=true');
    let rows = -1;
    await attempt(api, null, async (tx) => {
      rows = (await tx`SELECT role FROM v_member_entitlements WHERE user_id = ${me}::uuid`).length;
    });
    expect(rows).toBe(1);
  });

  test('L6: blocks are kept and ended by unblocked_at; inbox items are only marked read', async () => {
    const [block] = await owner<{ id: string }[]>`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${me}::uuid, ${other}::uuid, 'chat_actions') RETURNING id::text AS id`;
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list' WHERE id = ${block!.id}::uuid`,
      ),
    ).toBe('ok');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE blocks SET created_at = now() WHERE id = ${block!.id}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await attempt(api, me, (tx) => tx`DELETE FROM blocks WHERE id = ${block!.id}::uuid`),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${other}::uuid, ${me}::uuid, 'chat_actions')`,
      ),
    ).toBe('42501');
    const [item] = await owner<{ id: string }[]>`
      INSERT INTO inbox_items (user_id, template_code, params, deep_link)
      VALUES (${me}::uuid, 'N01', '{}'::jsonb, '/likes') RETURNING id::text AS id`;
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE inbox_items SET read_at = now() WHERE id = ${item!.id}::uuid`,
      ),
    ).toBe('ok');
    expect(
      await attempt(
        api,
        me,
        (tx) => tx`UPDATE inbox_items SET deep_link = '/x' WHERE id = ${item!.id}::uuid`,
      ),
    ).toBe('42501');
    expect(
      await attempt(
        api,
        me,
        (tx) =>
          tx`INSERT INTO inbox_items (user_id, template_code, params, deep_link)
           VALUES (${me}::uuid, 'N01', '{}'::jsonb, '/likes')`,
      ),
    ).toBe('42501');
    // Reads: a member sees only its own inbox items, and only the blocks it made; the blocked side
    // never learns of a block.
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${other}::uuid, ${me}::uuid, 'chat_actions')`;
    let reads:
      { ownInbox: number; othersInbox: number; mine: number; againstMe: number } | undefined;
    await attempt(api, other, async (tx) => {
      const [row] = await tx<
        { ownInbox: number; othersInbox: number; mine: number; againstMe: number }[]
      >`
        SELECT (SELECT count(*)::int FROM inbox_items WHERE user_id = ${other}::uuid) AS "ownInbox",
               (SELECT count(*)::int FROM inbox_items WHERE user_id = ${me}::uuid) AS "othersInbox",
               (SELECT count(*)::int FROM blocks WHERE blocker_id = ${other}::uuid) AS mine,
               (SELECT count(*)::int FROM blocks WHERE blocked_id = ${other}::uuid) AS "againstMe"`;
      reads = row;
    });
    expect(reads).toEqual({ ownInbox: 0, othersInbox: 0, mine: 1, againstMe: 0 });
    let myReads: { inbox: number } | undefined;
    await attempt(api, me, async (tx) => {
      [myReads] = await tx<{ inbox: number }[]>`
        SELECT count(*)::int AS inbox FROM inbox_items WHERE user_id = ${me}::uuid`;
    });
    expect(myReads?.inbox).toBe(1);
    // Only the blocker ends a block. (`block` is the member's own block of `other` from the start
    // of this test, still standing.) With a WHERE or RETURNING the read policy alone would hide
    // the row, so the update here has neither: only the update policy stands between `other` and
    // the member's block. It reaches `other`'s own blocks and nothing else.
    const standing = block;
    let own = -1;
    let updated = -1;
    let stillBlocked = false;
    expect(
      await attempt(api, other, async (tx) => {
        const [mine] = await tx<{ own: number }[]>`SELECT count(*)::int AS own FROM blocks`;
        own = mine!.own;
        updated = (await tx`UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list'`)
          .count;
        // The outcome, read in the same transaction (a second connection would not see the
        // update): the pair is still blocked. `is_blocked_pair()` is a definer read of `blocks`.
        const [pair] = await tx<{ blocked: boolean }[]>`
          SELECT is_blocked_pair(${me}::uuid, ${other}::uuid) AS blocked`;
        stillBlocked = pair!.blocked;
      }),
    ).toBe('ok');
    expect(updated).toBe(own);
    expect(stillBlocked).toBe(true);
    const [still] = await owner<{ ended: boolean }[]>`
      SELECT unblocked_at IS NOT NULL AS ended FROM blocks WHERE id = ${standing!.id}::uuid`;
    expect(still!.ended).toBe(false);
  });

  test('L7: a consent cites a published document, or none; a draft only outside production', async () => {
    const [draft] = await owner<{ id: string }[]>`
      INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md)
      VALUES ('cookies', ${`9.${Number.parseInt(run.slice(0, 4), 16)}`}, 'en', 'Draft', 'Short', 'Body')
      RETURNING id::text AS id`;
    const insert = (tx: postgres.TransactionSql, documentId: string | null) =>
      tx`INSERT INTO consent_records (user_id, kind, action, version, screen_code, document_id)
         VALUES (${me}::uuid, 'terms', 'granted', '9.0', 'TEST', ${documentId}::uuid)`;
    // app_env() reads the app_environment row first; on a database with none (local, CI) the
    // app.env setting stands in for production.
    const [env] = await owner<{ rows: number }[]>`
      SELECT count(*)::int AS rows FROM app_environment`;
    const envRows = env?.rows ?? 0;
    try {
      expect(await attempt(api, me, (tx) => insert(tx, null))).toBe('ok');
      expect(await attempt(api, me, (tx) => insert(tx, draft!.id))).toBe('ok');
      if (envRows === 0) {
        expect(await attempt(api, me, (tx) => insert(tx, draft!.id), 'production')).toBe('42501');
      }
      const [published] = await owner<{ id: string }[]>`
        INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md, status,
                                     published_at)
        VALUES ('cookies', ${`8.${Number.parseInt(run.slice(0, 4), 16)}`}, 'en', 'Published', 'Short',
                'Body', 'published', now())
        RETURNING id::text AS id`;
      try {
        expect(await attempt(api, me, (tx) => insert(tx, published!.id), 'production')).toBe('ok');
      } finally {
        await owner`DELETE FROM legal_documents WHERE id = ${published!.id}::uuid`;
      }
    } finally {
      await owner`DELETE FROM legal_documents WHERE id = ${draft!.id}::uuid`;
    }
  });
});
