import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0102_age_check_admin.sql (MOD-09-API-06b, P-0490, TRX-282; GAP-MOD09-45 to
// GAP-MOD09-49) on a real database: the document permission, the period key, the `age_check`
// reason domain, the member message column, and the age-check visibility guard on
// `profiles.is_hidden`, as the admin API (app_admin_api) and the member API (app_api, its own
// profile). Every case runs in an owner transaction that is rolled back, so nothing stays.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}

/** Runs `body` in an owner transaction and rolls it back, answering what `body` returned. */
const rolledBack = async <T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** A member with a profile hidden as `reason`, in `tx`. */
const hiddenMember = async (tx: postgres.TransactionSql, reason = 'main_photo') => {
  n += 1;
  const [user] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`age.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                          is_hidden, hidden_reason)
    VALUES (${user!.id}::uuid, ${`Age${n}`}, DATE '1999-01-01', 'woman', 'men', 'long_term',
            true, ${reason})`;
  return user!.id;
};

/** An age check for `member` with `status`, `minutesAgo` old. */
const ageCheck = async (
  tx: postgres.TransactionSql,
  member: string,
  status: string,
  minutesAgo = 0,
) => {
  await tx`
    INSERT INTO age_verification_requests (user_id, status, decided_at, created_at)
    VALUES (${member}::uuid, ${status}, ${status === 'open' ? null : tx`now()`},
            now() - make_interval(mins => ${minutesAgo}))`;
};

/** The profile after `login` tries to show it, as `{ hidden, reason }`. */
const unhideAs = async (
  tx: postgres.TransactionSql,
  member: string,
  login: 'app_admin_api' | 'app_api',
) => {
  if (login === 'app_api') await tx`SELECT set_config('app.user_id', ${member}, true)`;
  await tx.unsafe(`SET LOCAL ROLE ${login}`);
  await tx`UPDATE profiles SET is_hidden = false, hidden_reason = NULL WHERE user_id = ${member}::uuid`;
  await tx`RESET ROLE`;
  const [row] = await tx<{ hidden: boolean; reason: string | null }[]>`
    SELECT is_hidden AS hidden, hidden_reason AS reason FROM profiles WHERE user_id = ${member}::uuid`;
  return row!;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0102 · the age check catalogue', () => {
  test('age_checks.view_document: sensitive, reason and step-up every time, held by super_admin (rule 25) and trust_safety_lead (owner, 14 Dec 2026)', async () => {
    const [permission] = await owner`
      SELECT domain, is_sensitive, requires_reason, requires_approval, requires_reauth,
             (SELECT array_agg(r.key ORDER BY r.key) FROM admin_role_permissions rp
                JOIN admin_roles r ON r.id = rp.role_id
               WHERE rp.permission_key = 'age_checks.view_document') AS roles
        FROM admin_permissions WHERE key = 'age_checks.view_document'`;
    expect({ ...permission }).toEqual({
      domain: 'safety',
      is_sensitive: true,
      requires_reason: true,
      requires_approval: false,
      requires_reauth: true,
      roles: ['super_admin', 'trust_safety_lead'],
    });
  });

  test('cases.age_check_due_days is 7 (owner, 14 Dec 2026), not public, in group safety', async () => {
    const [key] = await owner`
      SELECT value::text AS value, value_type, is_public, unit, group_key
        FROM remote_config WHERE key = 'cases.age_check_due_days'`;
    expect({ ...key }).toEqual({
      value: '7',
      value_type: 'int',
      is_public: false,
      unit: 'days',
      group_key: 'safety',
    });
  });

  test("decision_reasons takes the age_check domain, one domain CHECK, the owner's two codes seeded", async () => {
    const domains = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'decision_reasons'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%media_reject%'`;
    const codes = await owner<Record<string, unknown>[]>`
      SELECT code, category, label_key, member_message_key, is_permanent, is_active
        FROM decision_reasons WHERE domain = 'age_check' ORDER BY sort`;
    const inserts = await Promise.all(
      ['age_check', 'not_a_domain'].map(async (domain) => {
        try {
          await rolledBack(
            (tx) => tx`
              INSERT INTO decision_reasons (domain, code, label_key)
              VALUES (${domain}, 'test_only_code', 'test.label')`,
          );
          return 'ok';
        } catch (error) {
          return (error as { code?: string }).code;
        }
      }),
    );
    const reason = (code: string) => ({
      code,
      category: null,
      label_key: `reason.age_check.${code}`,
      member_message_key: `age_check.${code}`,
      is_permanent: false,
      is_active: true,
    });
    expect({ checks: domains.length, codes: codes.map((row) => ({ ...row })), inserts }).toEqual({
      checks: 1,
      codes: [reason('possible_minor'), reason('age_unclear')],
      inserts: ['ok', '23514'],
    });
  });

  test('age_verification_requests.member_message_key is a nullable text column', async () => {
    const [column] = await owner`
      SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'age_verification_requests' AND column_name = 'member_message_key'`;
    expect({ ...column }).toEqual({ data_type: 'text', is_nullable: 'YES' });
  });

  test('the guard is an owner-defined definer with a pinned search path, not callable by PUBLIC', async () => {
    const [fn] = await owner`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
             pg_get_userbyid(p.proowner) = current_user AS owned
        FROM pg_proc p WHERE p.proname = 'profiles_age_check_visibility_guard'`;
    const [trigger] = await owner`
      SELECT tgenabled AS enabled FROM pg_trigger
       WHERE tgname = 'trg_profiles_age_check_visibility' AND tgrelid = 'profiles'::regclass`;
    const shape: Record<string, unknown> = { ...fn, trigger: trigger?.enabled };
    expect(shape).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      public_execute: false,
      owned: true,
      trigger: 'O',
    });
  });
});

describe.skipIf(!ready)('0102 · the age-check visibility guard (GAP-MOD09-49)', () => {
  for (const status of ['open', 'expired', 'failed']) {
    test(`a newest check ${status}: the admin API's unhide (a main-photo approval) keeps the profile hidden as age_check`, async () => {
      const seen = await rolledBack(async (tx) => {
        const member = await hiddenMember(tx);
        await ageCheck(tx, member, status);
        return unhideAs(tx, member, 'app_admin_api');
      });
      expect(seen).toEqual({ hidden: true, reason: 'age_check' });
    });
  }

  test('a sanction lift (restricted) during an open check keeps the profile hidden', async () => {
    const seen = await rolledBack(async (tx) => {
      const member = await hiddenMember(tx, 'restricted');
      await ageCheck(tx, member, 'open');
      return unhideAs(tx, member, 'app_admin_api');
    });
    expect(seen).toEqual({ hidden: true, reason: 'age_check' });
  });

  // Since P-0478 (#473) the member login holds no write on is_hidden at all, so the member's own
  // unhide is refused by the grant before the guard runs; the profile stays hidden either way.
  test("the member's own unhide during an open check is refused; their profile stays hidden", async () => {
    const seen = await rolledBack(async (tx) => {
      const member = await hiddenMember(tx, 'member_break');
      await ageCheck(tx, member, 'open');
      await tx`SAVEPOINT own_unhide`;
      const refused = await unhideAs(tx, member, 'app_api').then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'error',
      );
      await tx`ROLLBACK TO SAVEPOINT own_unhide`;
      const [row] = await tx<{ hidden: boolean; reason: string | null }[]>`
        SELECT is_hidden AS hidden, hidden_reason AS reason FROM profiles WHERE user_id = ${member}::uuid`;
      return { refused, ...row! };
    });
    expect(seen).toEqual({ refused: '42501', hidden: true, reason: 'member_break' });
  });

  test('a newest check passed (after an earlier failed one) lets the profile show', async () => {
    const seen = await rolledBack(async (tx) => {
      const member = await hiddenMember(tx, 'age_check');
      await ageCheck(tx, member, 'failed', 60);
      await ageCheck(tx, member, 'passed');
      return unhideAs(tx, member, 'app_admin_api');
    });
    expect(seen).toEqual({ hidden: false, reason: null });
  });

  test('a passed check followed by a new open one blocks again', async () => {
    const seen = await rolledBack(async (tx) => {
      const member = await hiddenMember(tx);
      await ageCheck(tx, member, 'passed', 60);
      await ageCheck(tx, member, 'open');
      return unhideAs(tx, member, 'app_admin_api');
    });
    expect(seen).toEqual({ hidden: true, reason: 'age_check' });
  });

  test("no age check of one's own (another member has an open one): an unhide goes through; hiding and other updates are untouched", async () => {
    const seen = await rolledBack(async (tx) => {
      const checked = await hiddenMember(tx);
      await ageCheck(tx, checked, 'open');
      const member = await hiddenMember(tx);
      const shown = await unhideAs(tx, member, 'app_admin_api');
      await tx`UPDATE profiles SET hidden_reason = 'restricted' WHERE user_id = ${checked}::uuid`;
      await tx`UPDATE profiles SET nickname = 'Renamed' WHERE user_id = ${checked}::uuid`;
      const [other] = await tx<{ hidden: boolean; reason: string | null }[]>`
        SELECT is_hidden AS hidden, hidden_reason AS reason FROM profiles
         WHERE user_id = ${checked}::uuid`;
      return { shown, other: { ...other } };
    });
    expect(seen).toEqual({
      shown: { hidden: false, reason: null },
      other: { hidden: true, reason: 'restricted' },
    });
  });
});
