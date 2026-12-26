import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { runDevFixtures } from './dev-fixtures';
import { OPEN_GROUP_NAME } from './dev-fixtures-states';
import type { Io } from './local-tools';

// P-0997 (TRX-772): the group B states and `--clean`. The refusals need no services; the rest
// writes members under addresses unique to the run and removes them afterwards. The shared-row
// seeds (`--spotlight`'s config, `--international`, `--help-article`) are not run here: the API
// suites read those rows at the same time (the launch audit reads GH, the Spotlight and help
// suites their config and articles), so they are proven on a throwaway database instead (P-0997's
// entry), and `--clean` here must leave every shared row as it found it.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(process.env.DATABASE_URL && adminUrl && ownerUrl && process.env.REDIS_URL);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'The dev fixture tests need DATABASE_URL, ADMIN_DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  return { io, out, err };
};

const LOCAL_SOURCE = {
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  ADMIN_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  DATABASE_MIGRATION_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

test('P-0997 options are checked before any connection (exit 2)', async () => {
  for (const [argv, message] of [
    [['--plan', 'silver'], '--plan takes gold'],
    [['--password', 'short'], '--password takes 8 to 64 characters'],
    [['--password', 'x'.repeat(65)], '--password takes 8 to 64 characters'],
    [['--standing', 'banned'], '--standing takes restricted or suspended'],
    [['--billing', 'expired'], '--billing takes active, cancelled, grace or trialing'],
    [['--incoming-somewhat'], 'need --tag'],
    [['--intro'], 'need --tag'],
    [['--request'], 'need --tag'],
    [['--open-group'], 'need --tag'],
    [['--clean', '--tag', 'ok'], '--clean takes only --member and --partner'],
    [['--clean', '--plan', 'gold'], '--clean takes only --member and --partner'],
  ] as const) {
    const refused = capture();
    expect([argv, await runDevFixtures([...argv], LOCAL_SOURCE, refused.io)]).toEqual([argv, 2]);
    expect(refused.err.join('\n')).toContain(message);
    expect(refused.out).toEqual([]);
  }
});

describe.skipIf(!ready)('dev-fixtures P-0997 states on PostgreSQL', () => {
  let owner: postgres.Sql;
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  const member = `st.member.${run}@example.test`;
  const partner = `st.partner.${run}@example.test`;
  const source = { ...process.env, APP_ENV: 'local' };
  const base = ['--member', member, '--partner', partner];

  const seed = async (argv: string[]) => {
    const { io, err } = capture();
    const code = await runDevFixtures([...base, ...argv], source, io);
    return { code, text: err.join('\n') };
  };
  const state = async () => {
    const [row] = await owner<
      {
        id: string;
        role: string;
        plan: string;
        status: string;
        hidden: boolean;
        passwords: number;
        subscription: string | null;
        trials: number;
        live: number;
        actions: number;
        spotlight: number;
        sessions: number;
      }[]
    >`
      SELECT u.id::text AS id, u.role::text AS role, u.plan::text AS plan, u.status::text AS status,
             p.is_hidden AS hidden,
             (SELECT count(*)::int FROM password_credentials WHERE user_id = u.id) AS passwords,
             (SELECT string_agg(status::text, ',') FROM subscriptions WHERE user_id = u.id)
               AS subscription,
             (SELECT count(*)::int FROM trials WHERE user_id = u.id) AS trials,
             (SELECT count(*)::int FROM account_restrictions
               WHERE user_id = u.id AND lifted_at IS NULL) AS live,
             (SELECT count(*)::int FROM moderation_actions WHERE target_user_id = u.id) AS actions,
             (SELECT count(*)::int FROM spotlight_rotations WHERE user_id = u.id) AS spotlight,
             (SELECT count(*)::int FROM sessions WHERE user_id = u.id AND revoked_at IS NULL)
               AS sessions
        FROM users u JOIN profiles p ON p.user_id = u.id
       WHERE u.email = ${member}`;
    return row!;
  };
  const shared = () =>
    owner<{ value: string }[]>`
      SELECT string_agg(value, ' ' ORDER BY value) AS value FROM (
        SELECT key || '=' || value::text AS value FROM remote_config WHERE key LIKE 'spotlight.%'
        UNION ALL
        SELECT iso2 || '=' || allows_international::text || is_launch_market::text FROM countries
        UNION ALL
        SELECT 'help=' || count(*)::text FROM help_articles) AS rows`;

  beforeAll(() => {
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    try {
      await withSharedTablesLock(async () => {
        const ids = (
          await owner<{ id: string }[]>`SELECT id::text AS id FROM users
             WHERE email LIKE ${`%.${run}@example.test`}`
        ).map((row) => row.id);
        if (ids.length === 0) return;
        await owner`DELETE FROM trials WHERE user_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM transactions WHERE user_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM reactions WHERE actor_id = ANY(${ids}::uuid[]) OR target_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM groups WHERE owner_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM conversations WHERE user_a = ANY(${ids}::uuid[]) OR user_b = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM matches WHERE user_a = ANY(${ids}::uuid[]) OR user_b = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
      }, adminUrl);
    } finally {
      await owner.end();
    }
  });

  test('each member state is written, and --clean undoes all of it without touching shared rows', async () => {
    const before = await shared();
    const seeded = await seed([
      '--tag',
      run,
      '--plan',
      'gold',
      '--password',
      'Dev-fixture-pass-1',
      '--billing',
      'trialing',
      '--incoming-somewhat',
      '--intro',
      '--request',
      '--open-group',
      '--standing',
      'suspended',
    ]);
    expect([seeded.code, seeded.text]).toEqual([0, expect.stringContaining('standing: suspended')]);
    const me = await state();
    expect(me).toMatchObject({
      role: 'SUPER',
      plan: 'gold',
      status: 'suspended',
      hidden: true,
      passwords: 1,
      subscription: 'trialing',
      trials: 1,
      live: 1,
      // Not the sanction path (coordinator ruling): no moderation action is ever written.
      actions: 0,
      // Signed out everywhere, as a suspension does.
      sessions: 0,
    });
    const intro = /intro ([0-9a-f-]{36}) match [0-9a-f-]{36} with ([0-9a-f-]{36})/.exec(
      seeded.text,
    );
    const [session] = await owner<{ status: string; untimed: boolean; opened: boolean }[]>`
      SELECT status::text AS status, untimed,
             (CASE WHEN user_a = ${intro![2]!}::uuid THEN a_opened_at ELSE b_opened_at END)
               IS NOT NULL AS opened
        FROM intro_sessions WHERE id = ${intro![1]!}::uuid`;
    // Waiting for the member: the helper has it open, so the member's open starts it.
    expect(session).toEqual({ status: 'waiting', untimed: false, opened: true });
    const [received] = await owner<{ somewhat: number; requests: number; groups: number }[]>`
      SELECT (SELECT count(*)::int FROM reactions
               WHERE target_id = ${me.id}::uuid AND kind = 'somewhat' AND undone_at IS NULL)
               AS somewhat,
             (SELECT count(*)::int FROM dm_requests WHERE recipient_id = ${me.id}::uuid
               AND status = 'pending') AS requests,
             (SELECT count(*)::int FROM groups g JOIN profiles p ON p.user_id = ${me.id}::uuid
               WHERE g.name = ${OPEN_GROUP_NAME} AND g.status = 'active' AND g.join_rule = 'public'
                 AND g.city_id = p.city_id) AS groups`;
    expect(received).toEqual({ somewhat: 1, requests: 1, groups: 1 });

    const cleaned = await seed(['--clean']);
    expect([cleaned.code, cleaned.text]).toEqual([
      0,
      expect.stringContaining('restored: nothing shared'),
    ]);
    // The coordinator's check: no live restriction, the status back to active, the profile shown.
    expect(await state()).toMatchObject({
      role: 'CLASSIC',
      plan: 'premium',
      status: 'active',
      hidden: false,
      passwords: 0,
      subscription: 'active',
      trials: 0,
      live: 0,
      actions: 0,
      spotlight: 0,
    });
    const [after] = await owner<
      { somewhat: number; requests: number; intros: number; groups: number }[]
    >`
      SELECT (SELECT count(*)::int FROM reactions WHERE target_id = ${me.id}::uuid
               AND kind = 'somewhat') AS somewhat,
             (SELECT count(*)::int FROM dm_requests WHERE recipient_id = ${me.id}::uuid) AS requests,
             (SELECT count(*)::int FROM intro_sessions WHERE id = ${intro![1]!}::uuid) AS intros,
             (SELECT count(*)::int FROM groups WHERE name = ${OPEN_GROUP_NAME}
               AND owner_id IN (SELECT id FROM users WHERE email LIKE ${`%.${run}@example.test`}))
               AS groups`;
    expect(after).toEqual({ somewhat: 0, requests: 0, intros: 0, groups: 0 });
    expect(await shared()).toEqual(before);
  });

  test('restricted: the status follows the live restriction, and --clean lifts it', async () => {
    expect((await seed(['--standing', 'restricted', '--billing', 'grace'])).code).toBe(0);
    expect(await state()).toMatchObject({
      // A restriction keeps the member signed in (the run's own session link is live).
      sessions: expect.any(Number),
      status: 'restricted',
      hidden: false,
      live: 1,
      actions: 0,
      subscription: 'grace',
    });
    expect((await seed(['--clean'])).code).toBe(0);
    expect(await state()).toMatchObject({
      status: 'active',
      hidden: false,
      live: 0,
      subscription: 'active',
    });
  });
});
