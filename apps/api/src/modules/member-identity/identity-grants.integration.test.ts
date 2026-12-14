import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, writeStrength, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql, type SQL } from 'drizzle-orm';
import postgres from 'postgres';

// P-0459 (TRX-251; access review P-0443 H5, H7, H2) on PostgreSQL, as the member API login
// (app_api), with and without a member context: what the database refuses on `users`, `profiles`
// and the admin tables, and what the four guarded functions of migration 0076 allow. Members are
// made on the admin login and removed afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const workerUrl = process.env.WORKER_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

/** The PostgreSQL error code of a failed query (drizzle wraps the driver's error). */
const codeOf = async (query: Promise<unknown>): Promise<string> => {
  try {
    await query;
    return 'allowed';
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code ?? 'unknown';
  }
};

/**
 * A role set as the owner: since 0115 (P-0507, MOD-10 rule 4) no app login changes users.role or
 * plan outside the definer functions. P-0509's setMemberRoleForTest replaces this at merge-up.
 */
const setRoleAsOwner = async (id: string, role: string, plan: string) => {
  const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', { max: 1, onnotice: () => {} });
  try {
    await owner`UPDATE users SET is_verified = true, verified_at = now(),
                                 role = ${role}::member_role_t, plan = ${plan}::plan_t
                 WHERE id = ${id}::uuid`;
  } finally {
    await owner.end();
  }
};

describe.skipIf(!memberUrl || !adminUrl)('member identity and profile grants (P-0459)', () => {
  let api: Database;
  let admin: Database;
  const members: string[] = [];
  const admins: string[] = [];
  let a = '';
  let b = '';

  let n = 0;
  const newMember = async (status = 'active') => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`grants.${run}.${n}@example.test`}, 'Synthetic', 'Member',
              ${status}::account_status_t, ${status === 'onboarding' ? 9 : 10})
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, birth_date_locked_at, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Gr${n}x`}, DATE '1995-01-01', now(), 'woman', 'men', 'long_term')`);
    members.push(row!.id);
    return row!.id;
  };
  /** One statement as member `as`, in that member's transaction. */
  const asMember = (as: string, query: SQL) => withMemberTx(api, as, (tx) => tx.execute(query));
  const one = async <T>(query: Promise<T[]>) => (await query)[0];

  beforeAll(async () => {
    api = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    a = await newMember();
    b = await newMember();
  });
  afterAll(async () => {
    await withSharedTablesLock(
      () => admin.db.execute(sql`DELETE FROM users WHERE id IN ${members}`),
      adminUrl!,
    );
    // The synthetic admin wrote no audit row, so it can go.
    if (admins.length > 0)
      await admin.db.execute(sql`DELETE FROM admin_users WHERE id IN ${admins}`);
    await api.close();
    await admin.close();
  });

  test('H5: no member can read an e-mail from users, its own included; member_email gives its own only', async () => {
    expect(await codeOf(asMember(a, sql`SELECT email FROM users WHERE id = ${b}::uuid`))).toBe(
      '42501',
    );
    expect(await codeOf(asMember(a, sql`SELECT email FROM users WHERE id = ${a}::uuid`))).toBe(
      '42501',
    );
    expect(await codeOf(api.db.execute(sql`SELECT email FROM users LIMIT 1`))).toBe('42501');
    expect(await one(asMember(a, sql`SELECT member_email(${a}::uuid)::text AS email`))).toEqual({
      email: `grants.${run}.1@example.test`,
    });
    expect(await codeOf(asMember(a, sql`SELECT member_email(${b}::uuid)`))).toBe('42501');
    expect(await codeOf(api.db.execute(sql`SELECT member_email(${b}::uuid)`))).toBe('42501');
  });

  test('H5: an account is found by e-mail only outside a member context', async () => {
    expect(
      await one(
        api.db.execute(
          sql`SELECT member_id_by_email(${`grants.${run}.2@example.test`})::text AS id`,
        ),
      ),
    ).toEqual({ id: b });
    expect(
      await one(
        api.db.execute(sql`SELECT member_id_by_email(${`nobody.${run}@example.test`}) AS id`),
      ),
    ).toEqual({ id: null });
    expect(
      await codeOf(asMember(a, sql`SELECT member_id_by_email(${`grants.${run}.2@example.test`})`)),
    ).toBe('42501');
  });

  test('H5: a member cannot set its role, plan, verified flag or status; its names and locale it can', async () => {
    for (const change of [
      sql`role = 'SUPER'`,
      sql`plan = 'gold'`,
      sql`is_verified = true`,
      sql`status = 'active'`,
      sql`email = ${`taken.${run}@example.test`}`,
    ]) {
      expect(await codeOf(asMember(a, sql`UPDATE users SET ${change} WHERE id = ${a}::uuid`))).toBe(
        '42501',
      );
    }
    expect(
      await codeOf(
        asMember(
          a,
          sql`UPDATE users SET first_name = 'Renamed', locale = 'fr' WHERE id = ${a}::uuid`,
        ),
      ),
    ).toBe('allowed');
    expect(
      await codeOf(
        api.db.execute(sql`
          INSERT INTO users (email, status, onboarding_step, role)
          VALUES (${`insert.${run}@example.test`}, 'onboarding', 3, 'SUPER')`),
      ),
    ).toBe('42501');
  });

  test('H5: the users grant names every column but email, so a new column is a decision', async () => {
    const rows = await admin.db.execute<{ column_name: string; granted: boolean }>(sql`
      SELECT c.column_name,
             has_column_privilege('app_api', 'users', c.column_name, 'SELECT') AS granted
        FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.table_name = 'users'`);
    expect(rows.filter((row) => !row.granted).map((row) => row.column_name)).toEqual(['email']);
  });

  test('H5: complete_onboarding ends the member’s own onboarding once, with its role_history row', async () => {
    const onboarding = await newMember('onboarding');
    expect(await codeOf(asMember(a, sql`SELECT complete_onboarding(${onboarding}::uuid)`))).toBe(
      '42501',
    );
    expect(
      await one(asMember(onboarding, sql`SELECT complete_onboarding(${onboarding}::uuid) AS done`)),
    ).toEqual({ done: true });
    expect(
      await one(asMember(onboarding, sql`SELECT complete_onboarding(${onboarding}::uuid) AS done`)),
    ).toEqual({ done: false });
    expect(
      await one(
        admin.db.execute(sql`
          SELECT u.status::text AS status, u.role::text AS role,
                 (SELECT count(*)::int FROM role_history h
                   WHERE h.user_id = u.id AND h.reason = 'signup_complete') AS history
            FROM users u WHERE u.id = ${onboarding}::uuid`),
      ),
    ).toEqual({ status: 'active', role: 'BASIC', history: 1 });
  });

  test('H2: a member cannot un-hide itself or change its birth date, incognito, distance or strength', async () => {
    await admin.db.execute(
      sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended' WHERE user_id = ${a}::uuid`,
    );
    for (const change of [
      sql`is_hidden = false`,
      sql`hidden_reason = NULL`,
      sql`birth_date = DATE '1990-01-01'`,
      sql`birth_date_locked_at = NULL`,
      sql`incognito = true`,
      sql`show_distance = false`,
      sql`profile_strength = 100`,
      sql`premium_sections_done = ARRAY['career']`,
    ]) {
      expect(
        await codeOf(asMember(a, sql`UPDATE profiles SET ${change} WHERE user_id = ${a}::uuid`)),
      ).toBe('42501');
    }
    expect(
      await codeOf(
        asMember(
          a,
          sql`UPDATE profiles SET bio = 'Hello', spotlight_opt_out = true WHERE user_id = ${a}::uuid`,
        ),
      ),
    ).toBe('allowed');
    expect(
      await one(admin.db.execute(sql`SELECT is_hidden FROM profiles WHERE user_id = ${a}::uuid`)),
    ).toEqual({ is_hidden: true });
  });

  test('H2: set_profile_strength stores the member’s own score from 0 to 100, never another’s', async () => {
    expect(
      await codeOf(asMember(a, sql`SELECT set_profile_strength(${a}::uuid, 70::smallint)`)),
    ).toBe('allowed');
    expect(
      await codeOf(asMember(a, sql`SELECT set_profile_strength(${b}::uuid, 100::smallint)`)),
    ).toBe('42501');
    expect(
      await codeOf(api.db.execute(sql`SELECT set_profile_strength(${b}::uuid, 100::smallint)`)),
    ).toBe('42501');
    expect(
      await codeOf(asMember(a, sql`SELECT set_profile_strength(${a}::uuid, 101::smallint)`)),
    ).toBe('22023');
    expect(
      await one(
        admin.db.execute(sql`
          SELECT (SELECT profile_strength FROM profiles WHERE user_id = ${a}::uuid) AS a,
                 (SELECT profile_strength FROM profiles WHERE user_id = ${b}::uuid) AS b`),
      ),
    ).toEqual({ a: 70, b: 0 });
  });

  test('H2: writeStrength (packages/db) stores the score in the member’s transaction and on the worker and admin logins', async () => {
    await withMemberTx(api, b, (tx) => writeStrength(tx, b, 55));
    expect(await codeOf(withMemberTx(api, a, (tx) => writeStrength(tx, b, 99)))).toBe('42501');
    const worker = createDatabase({
      url: workerUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    try {
      await worker.db.transaction((tx) => writeStrength(tx, a, 35));
    } finally {
      await worker.close();
    }
    // The admin login after an A13 moderation decision (it has BYPASSRLS, as the worker does).
    await admin.db.transaction((tx) => writeStrength(tx, b, 45));
    await admin.db.transaction((tx) => writeStrength(tx, b, 55));
    expect(
      await one(
        admin.db.execute(sql`
          SELECT (SELECT profile_strength FROM profiles WHERE user_id = ${a}::uuid) AS a,
                 (SELECT profile_strength FROM profiles WHERE user_id = ${b}::uuid) AS b`),
      ),
    ).toEqual({ a: 35, b: 55 });
  });

  test('MOD-06: withdraw_verification takes the member’s own badge and paid role back, once recorded', async () => {
    const verified = await newMember();
    await setRoleAsOwner(verified, 'CLASSIC', 'free');
    expect(await codeOf(asMember(a, sql`SELECT withdraw_verification(${verified}::uuid)`))).toBe(
      '42501',
    );
    expect(await codeOf(api.db.execute(sql`SELECT withdraw_verification(${verified}::uuid)`))).toBe(
      '42501',
    );
    await asMember(verified, sql`SELECT withdraw_verification(${verified}::uuid)`);
    expect(
      await one(
        admin.db.execute(sql`
          SELECT u.role::text AS role, u.is_verified, u.verified_at,
                 (SELECT count(*)::int FROM role_history h
                   WHERE h.user_id = u.id AND h.reason = 'biometric_consent_withdrawn'
                     AND h.from_role = 'CLASSIC' AND h.to_role = 'BASIC') AS history
            FROM users u WHERE u.id = ${verified}::uuid`),
      ),
    ).toEqual({ role: 'BASIC', is_verified: false, verified_at: null, history: 1 });
  });

  test('refresh_member_role: the member recomputes only its own role, recorded as its own', async () => {
    const paid = await newMember();
    // Gold without a subscription: a role the facts do not support, so the recompute takes it back.
    await setRoleAsOwner(paid, 'SUPER', 'gold');
    expect(
      await codeOf(asMember(a, sql`SELECT refresh_member_role(${paid}::uuid, 'test', 'admin')`)),
    ).toBe('42501');
    expect(
      await codeOf(api.db.execute(sql`SELECT refresh_member_role(${paid}::uuid, 'test')`)),
    ).toBe('42501');
    // An admin id passed by the member is not recorded either (reviewer, #444).
    const [someAdmin] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status)
      VALUES (${`grants-admin.${run}@1minit.com`}, 'Synthetic Admin', 'grants', 'invited')
      RETURNING id::text AS id`);
    admins.push(someAdmin!.id);
    await asMember(
      paid,
      sql`SELECT refresh_member_role(${paid}::uuid, 'grants_test', 'admin', ${someAdmin!.id}::uuid)`,
    );
    expect(
      await one(
        admin.db.execute(sql`
          SELECT u.role::text AS role, h.actor_kind::text AS actor, h.admin_id
            FROM users u JOIN role_history h ON h.user_id = u.id AND h.reason = 'grants_test'
           WHERE u.id = ${paid}::uuid`),
      ),
    ).toMatchObject({ actor: 'member', admin_id: null });
    expect(
      await one(
        admin.db.execute(sql`SELECT role::text AS role FROM users WHERE id = ${paid}::uuid`),
      ),
    ).not.toEqual({ role: 'SUPER' });
  });

  test('H7: app_api holds no INSERT on admin_audit_log, its partitions or the chain sequence', async () => {
    const [row] = await admin.db.execute<Record<string, boolean>>(sql`
      SELECT has_table_privilege('app_api', 'admin_audit_log', 'INSERT') AS parent,
             has_table_privilege('app_api', 'admin_audit_log_default', 'INSERT') AS partition,
             has_sequence_privilege('app_api', 'admin_audit_chain_seq', 'USAGE') AS sequence,
             has_table_privilege('app_api', 'admin_users', 'SELECT') AS admins`);
    expect(row).toEqual({ parent: false, partition: false, sequence: false, admins: false });
  });

  test('H7: the member API reads and writes no admin credentials and cannot write the audit chain', async () => {
    for (const query of [
      sql`SELECT password_hash FROM admin_users LIMIT 1`,
      sql`SELECT token_hash FROM admin_sessions LIMIT 1`,
      sql`SELECT totp_secret_enc FROM admin_mfa_factors LIMIT 1`,
      sql`SELECT 1 FROM admin_user_roles LIMIT 1`,
      sql`SELECT 1 FROM v_admin_effective_permissions LIMIT 1`,
      sql`SELECT nextval('admin_audit_chain_seq')`,
      sql`INSERT INTO admin_audit_log (actor_kind, action, target_type) VALUES ('system', 'forged.entry', 'test')`,
      sql`INSERT INTO admin_audit_log_default (actor_kind, action, target_type) VALUES ('system', 'forged.entry', 'test')`,
      sql`UPDATE admin_users SET password_hash = 'x' WHERE false`,
    ]) {
      expect(await codeOf(api.db.execute(query))).toBe('42501');
    }
  });
});
