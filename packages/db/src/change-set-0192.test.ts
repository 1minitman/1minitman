import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0192_email_unsubscribe_tokens.sql and its roles.sql grants
// (MOD-11-API-followup-email-unsubscribe, P-0560, TRX-386, GAP-MOD11-06) on a real database: the
// token table no app role can read or write, the three definers with their guards and grants, the
// refusal of required categories and required e-mail channels at issue, the 60-day life from
// `notifications.unsubscribe_token_days`, and a suppression that never downgrades an existing
// reason. Every row is synthetic; members, templates and suppressions are removed again.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady({ api: urls.api, worker: urls.worker, migration: urls.migration });
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);
const run = randomUUID().slice(0, 8);
const users: string[] = [];
const addresses: string[] = [];
const templates: string[] = [];
const CATEGORY = `t0192_${run}`;
/** Transactional with no template at all: only `is_transactional` can refuse it. */
const TRANSACTIONAL = `t0192tx_${run}`;

afterAll(async () => {
  if (ready) {
    await owner`DELETE FROM email_suppressions WHERE email = ANY(${addresses}::citext[])`;
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    if (templates.length > 0) {
      await owner`DELETE FROM notification_templates WHERE code = ANY(${templates})`;
    }
    await owner`DELETE FROM notification_categories WHERE key = ANY(${[CATEGORY, TRANSACTIONAL]})`;
  }
  await Promise.all([api.end(), worker.end(), owner.end()]);
});

class Rollback extends Error {}
/** One transaction of `sql` with the member context set; always rolled back. */
const asMember = async <T>(
  memberId: string | null,
  run: (tx: postgres.TransactionSql) => Promise<T>,
) => {
  let value: T | undefined;
  await api
    .begin(async (tx) => {
      if (memberId) await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

const member = async () => {
  const id = randomUUID();
  const email = `sc0192-${run}-${id.slice(0, 8)}@example.test`;
  users.push(id);
  addresses.push(email);
  await owner`INSERT INTO users (id, email, first_name) VALUES (${id}, ${email}, 'Test')`;
  return { id, email };
};
const hash = () => createHash('sha256').update(randomBytes(32).toString('base64url')).digest();
const issue = (userId: string, category: string, tokenHash = hash()) =>
  worker`SELECT issue_email_unsubscribe_token(${userId}::uuid, ${category}, ${tokenHash}::sha256_hash) AS expires`;
const refusal = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
  return 'no refusal';
};
/** A template code no seed or other suite holds now. */
const freeCode = async () => {
  const [row] = await owner<{ code: string }[]>`
    SELECT 'N' || lpad(n::text, 2, '0') AS code FROM generate_series(98, 40, -1) n
     WHERE NOT EXISTS (SELECT 1 FROM notification_templates t
                        WHERE t.code = 'N' || lpad(n::text, 2, '0'))
     LIMIT 1`;
  templates.push(row!.code);
  return row!.code;
};

describe.skipIf(!ready)('0192 · email_unsubscribe_tokens', () => {
  test('RLS forced, no policy; only the worker reads it; the member cascade needs no grant', async () => {
    const [table] = await owner<{ rls: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
        FROM pg_class c WHERE c.oid = 'email_unsubscribe_tokens'::regclass`;
    expect(table).toEqual({ rls: true, forced: true, policies: 0 });
    const grants = await owner`
      SELECT r AS role,
             has_table_privilege(r, 'email_unsubscribe_tokens', 'INSERT, UPDATE') AS writes,
             has_table_privilege(r, 'email_unsubscribe_tokens', 'DELETE') AS "delete",
             has_table_privilege(r, 'email_unsubscribe_tokens', 'SELECT') AS reads
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) r ORDER BY r`;
    expect([...grants]).toEqual([
      { role: 'app_admin_api', writes: false, delete: false, reads: false },
      { role: 'app_api', writes: false, delete: false, reads: false },
      // The worker deletes expired links in retention.purge (P-0612).
      { role: 'app_worker', writes: false, delete: true, reads: true },
    ]);
    expect(await refusal(api`SELECT count(*) FROM email_unsubscribe_tokens`)).toContain(
      'permission denied',
    );
    expect(await refusal(api`DELETE FROM email_unsubscribe_tokens`)).toContain('permission denied');
    const { id } = await member();
    const tokenHash = hash();
    await issue(id, 'news', tokenHash);
    // The worker bypasses RLS, so its purge checks see the row despite the forced policy-less RLS.
    const [seen] = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE token_hash = ${tokenHash}`;
    expect(seen!.n).toBe(1);
    // Removing the member as the API does (onboarding, in member context) takes its links with
    // it, with no grant on this table: the ON DELETE CASCADE runs as the table's owner.
    await api.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      await tx`DELETE FROM users WHERE id = ${id}`;
    });
    const [left] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE user_id = ${id}`;
    expect(left!.n).toBe(0);
  });

  test('the definers: pinned search_path, PUBLIC revoked, the one caller each', async () => {
    const seen = await owner`
      SELECT p.proname AS name, p.prosecdef AS definer,
             'search_path=public, pg_temp' = ANY(p.proconfig) AS path,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname IN ('issue_email_unsubscribe_token', 'email_unsubscribe_target',
                           'suppress_marketing_email')
       ORDER BY p.proname`;
    const off = { definer: true, path: true, admin: false, publicRole: false };
    expect([...seen]).toEqual([
      { name: 'email_unsubscribe_target', ...off, api: true, worker: false },
      { name: 'issue_email_unsubscribe_token', ...off, api: false, worker: true },
      { name: 'suppress_marketing_email', ...off, api: true, worker: false },
    ]);
  });

  test('the token life: notifications.unsubscribe_token_days, 60, not public', async () => {
    const [key] = await owner`
      SELECT value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key, source_ref
        FROM remote_config WHERE key = 'notifications.unsubscribe_token_days'`;
    expect(key).toEqual({
      value: 60,
      value_type: 'int',
      is_public: false,
      min: 30,
      max: 365,
      unit: 'days',
      group_key: 'notifications',
      source_ref: 'TRX-386',
    });
  });
});

describe.skipIf(!ready)('0192 · issue and look up', () => {
  test('a link lives 60 days; the target answers its member and category until then', async () => {
    const { id } = await member();
    const tokenHash = hash();
    const [row] = await issue(id, 'news', tokenHash);
    const days = (new Date(row!.expires as string).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(59.9);
    expect(days).toBeLessThanOrEqual(60);
    const target = await api`SELECT user_id::text AS user_id, category_key
                               FROM email_unsubscribe_target(${tokenHash}::sha256_hash)`;
    expect([...target]).toEqual([{ user_id: id, category_key: 'news' }]);
    await owner`UPDATE email_unsubscribe_tokens SET expires_at = now() - interval '1 second',
                       created_at = now() - interval '61 days'
                 WHERE token_hash = ${tokenHash}`;
    expect([
      ...(await api`SELECT * FROM email_unsubscribe_target(${tokenHash}::sha256_hash)`),
    ]).toEqual([]);
    // The member's expired links go when the next one is issued.
    await issue(id, 'news');
    const [left] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE token_hash = ${tokenHash}`;
    expect(left!.n).toBe(0);
  });

  test('a transactional category or a required e-mail channel is never issued', async () => {
    const { id } = await member();
    for (const category of ['billing', 'security', 'account']) {
      expect(await refusal(issue(id, category))).toBe('22023 category e-mail is required');
    }
    expect(await refusal(issue(id, `nope_${run}`))).toBe('22023 unknown category');
    // A transactional category with no template: no required channel anywhere, so the refusal
    // can only come from `is_transactional` (MOD-11 rule 5).
    await owner`INSERT INTO notification_categories (key, label_key, is_transactional, default_email, sort)
                VALUES (${TRANSACTIONAL}, 'ncat.likes', true, true, 99)`;
    expect(await refusal(issue(id, TRANSACTIONAL))).toBe('22023 category e-mail is required');
    await owner`INSERT INTO notification_categories (key, label_key, default_email, sort)
                VALUES (${CATEGORY}, 'ncat.likes', true, 99)`;
    const code = await freeCode();
    await owner`INSERT INTO notification_templates
        (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template,
         throttle_rule, bypass_quiet_hours, required_channels)
      VALUES (${code}, ${CATEGORY}, '{push,email}', 'P-0560 test', 'n11.title', 'n11.body',
              'D1-Home', 'welcome', 'once', false, '{email}')`;
    expect(await refusal(issue(id, CATEGORY))).toBe('22023 category e-mail is required');
    // Required on push only: e-mail stays optional, so the link is issued.
    await owner`UPDATE notification_templates SET required_channels = '{push}' WHERE code = ${code}`;
    expect(await refusal(issue(id, CATEGORY))).toBe('no refusal');
    // An inactive template requires nothing.
    await owner`UPDATE notification_templates SET required_channels = '{email}', is_active = false
                 WHERE code = ${code}`;
    expect(await refusal(issue(id, CATEGORY))).toBe('no refusal');
    const [rows] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE user_id = ${id}`;
    expect(rows!.n).toBe(2);
  });

  test('issue refuses a member context', async () => {
    const { id } = await member();
    const refused = await refusal(
      worker.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${id}, true)`;
        await tx`SELECT issue_email_unsubscribe_token(${id}::uuid, 'news', ${hash()}::sha256_hash)`;
      }),
    );
    expect(refused).toBe('42501 worker context required');
  });
});

describe.skipIf(!ready)('0192 · suppress_marketing_email', () => {
  test("the member's own address, as unsubscribe_marketing, in member context only", async () => {
    const { id, email } = await member();
    const other = await member();
    expect(
      await refusal(asMember(id, (tx) => tx`SELECT suppress_marketing_email(${other.id}::uuid)`)),
    ).toBe('42501 actor mismatch');
    expect(
      await refusal(asMember(null, (tx) => tx`SELECT suppress_marketing_email(${id}::uuid)`)),
    ).toBe('42501 member context required');
    await api.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${id}, true)`;
      await tx`SELECT suppress_marketing_email(${id}::uuid)`;
      await tx`SELECT suppress_marketing_email(${id}::uuid)`;
    });
    const rows = await owner`SELECT email::text AS email, reason FROM email_suppressions
                               WHERE email = ANY(${[email, other.email]}::citext[])`;
    expect([...rows]).toEqual([{ email, reason: 'unsubscribe_marketing' }]);
  });

  test('an existing hard bounce or complaint keeps its reason', async () => {
    for (const reason of ['hard_bounce', 'complaint']) {
      const { id, email } = await member();
      await owner`INSERT INTO email_suppressions (email, reason) VALUES (${email}, ${reason})`;
      await api.begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${id}, true)`;
        await tx`SELECT suppress_marketing_email(${id}::uuid)`;
      });
      const [row] = await owner`SELECT reason FROM email_suppressions WHERE email = ${email}`;
      expect(row).toEqual({ reason });
    }
  });
});
