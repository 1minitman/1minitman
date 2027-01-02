import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { runDevFixtures } from './dev-fixtures';
import { INTRO_REPLY_TEXT, OPEN_GROUP_NAME } from './dev-fixtures-states';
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
    [['--intro-reply'], 'need --tag'],
    [['--capped', '--plan', 'gold'], 'not with --plan'],
    [['--clean', '--capped'], '--clean takes only --member and --partner'],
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
        const ids =
          // P-1437: a member with a moderation action stays, as the ledger does (append-only: a
          // delete would null its `target_user_id`, which the trigger refuses).
          (
            await owner<{ id: string }[]>`SELECT id::text AS id FROM users u
             WHERE email LIKE ${`%.${run}@example.test`}
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`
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

  // P-1228 (TRX-1002): each new flag's round trip, and `--clean` run twice changes nothing more.
  const specsViewed = async () => {
    const rows = await owner<{ count: number }[]>`
      SELECT c.count FROM usage_counters c JOIN users u ON u.id = c.user_id
       WHERE u.email = ${member} AND c.metric = 'specs_viewed'`;
    return rows.map((row) => row.count);
  };

  test('P-1228 --capped: verified Free at the daily cap; --clean puts Premium and the count back', async () => {
    const seeded = await seed(['--capped']);
    expect([seeded.code, seeded.text]).toEqual([
      0,
      expect.stringContaining('capped: verified Free'),
    ]);
    const [cap] = await owner<{ cap: number }[]>`SELECT daily_spec_cap('ACTIVE') AS cap`;
    expect(await state()).toMatchObject({ role: 'ACTIVE', plan: 'free' });
    expect(await specsViewed()).toEqual([cap!.cap]);
    const cleaned = await seed(['--clean']);
    expect(cleaned.text).toContain('capped count restored');
    expect(await state()).toMatchObject({ role: 'CLASSIC', plan: 'premium' });
    // There was no row today: none is left.
    expect(await specsViewed()).toEqual([]);
    const again = await seed(['--clean']);
    expect([again.code, again.text]).toEqual([0, expect.not.stringContaining('capped count')]);
    expect(await specsViewed()).toEqual([]);
  });

  test('P-1228 --capped over a count already there: --clean restores that count exactly', async () => {
    expect((await seed([])).code).toBe(0);
    const { id } = await state();
    // The member's local day as `memberLocalDay` reads it: the profile's zone, else the country's.
    const [today] = await owner<{ day: string }[]>`
      SELECT (now() AT TIME ZONE coalesce(p.timezone, c.timezone_default, 'UTC'))::date::text AS day
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
        LEFT JOIN countries c ON c.iso2 = u.country
       WHERE u.id = ${id}`;
    await owner`
      INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
      VALUES (${id}, 'specs_viewed', ${today!.day}::date, 'day', 3)`;
    expect((await seed(['--capped'])).code).toBe(0);
    expect(await specsViewed()).not.toEqual([3]);
    expect((await seed(['--clean'])).code).toBe(0);
    expect(await specsViewed()).toEqual([3]);
    await owner`DELETE FROM usage_counters WHERE user_id = ${id} AND metric = 'specs_viewed'`;
  });

  // `discovery.scarcity_threshold` is a shared row, but no API suite reads its value: A24's test
  // reads keys and groups, and the deck's scarcity test counts joins in a city of its own.
  test('P-1228 --no-scarcity: the threshold at 1, and --clean puts the old value back once', async () => {
    const threshold = async () =>
      (
        await owner<{ value: string }[]>`
          SELECT value::text AS value FROM remote_config WHERE key = 'discovery.scarcity_threshold'`
      )[0]!.value;
    const before = await threshold();
    const seeded = await seed(['--no-scarcity']);
    expect([seeded.code, seeded.text]).toEqual([0, expect.stringContaining('no scarcity')]);
    expect(await threshold()).toBe('1');
    // A second seed keeps the first value to restore (the undo is written once).
    expect((await seed(['--no-scarcity'])).code).toBe(0);
    const cleaned = await seed(['--clean']);
    expect(cleaned.text).toContain('restored: discovery.scarcity_threshold');
    expect(await threshold()).toBe(before);
    expect((await seed(['--clean'])).text).toContain('restored: nothing shared');
    expect(await threshold()).toBe(before);
  });

  test('P-1228 --intro-reply: refused until the intro is live; then the helper’s one message, and the member told by id', async () => {
    const tag = `r${run}`.slice(0, 12);
    const seeded = await seed(['--tag', tag, '--intro']);
    const intro = /intro ([0-9a-f-]{36}) match/.exec(seeded.text)![1]!;
    await expect(seed(['--tag', tag, '--intro-reply'])).rejects.toThrow('not live');
    // The member's open starts it (as D6 does); here the session is made live directly.
    await owner`
      UPDATE intro_sessions SET status = 'live', a_opened_at = coalesce(a_opened_at, now()),
             b_opened_at = coalesce(b_opened_at, now()), started_at = now(),
             ends_at = now() + interval '1 minute' WHERE id = ${intro}`;
    const { id } = await state();
    const heard: string[] = [];
    const listener = new Bun.RedisClient(process.env.REDIS_URL!);
    await listener.subscribe(`ch:user:${id}`, (message) => heard.push(message));
    try {
      const replied = await seed(['--tag', tag, '--intro-reply']);
      expect([replied.code, replied.text]).toEqual([0, expect.stringContaining(intro)]);
      const messages = await owner<{ body: string; mine: boolean }[]>`
        SELECT body, sender_id = ${id}::uuid AS mine FROM intro_messages
         WHERE intro_session_id = ${intro}`;
      expect([...messages]).toEqual([{ body: INTRO_REPLY_TEXT, mine: false }]);
      for (let i = 0; i < 50 && heard.length === 0; i += 1) await Bun.sleep(20);
      expect(heard.map((text) => JSON.parse(text) as unknown)).toEqual([
        { type: 'intro.message', data: { intro_session_id: intro } },
      ]);
    } finally {
      listener.close();
    }
    expect((await seed(['--clean'])).code).toBe(0);
    const [left] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM intro_messages WHERE intro_session_id = ${intro}`;
    expect(left!.n).toBe(0);
  });

  test('P-1437 --warning: one system warn action on the member, the account unchanged', async () => {
    const own = `warn.member.${run}@example.test`;
    const { io, err } = capture();
    const argv = ['--member', own, '--partner', partner, '--warning'];
    expect(await runDevFixtures(argv, source, io)).toBe(0);
    expect(err.join('\n')).toContain('warning: one warn action');
    const rows = await owner<{ action: string; actor: string; status: string }[]>`
      SELECT a.action::text AS action, a.actor_kind::text AS actor, u.status::text AS status
        FROM moderation_actions a JOIN users u ON u.id = a.target_user_id
       WHERE u.email = ${own}`;
    expect([...rows]).toEqual([{ action: 'warn', actor: 'system', status: 'active' }]);
  });

  test('P-1438 --age-check: one open age check, due in a week, the account unchanged', async () => {
    const own = `age.member.${run}@example.test`;
    const { io, err } = capture();
    const argv = ['--member', own, '--partner', partner, '--age-check'];
    expect(await runDevFixtures(argv, source, io)).toBe(0);
    expect(err.join('\n')).toContain('age check: open');
    const rows = await owner<{ status: string; due: boolean; account: string }[]>`
      SELECT a.status, a.due_at > now() + interval '6 days' AS due, u.status::text AS account
        FROM age_verification_requests a JOIN users u ON u.id = a.user_id
       WHERE u.email = ${own}`;
    expect([...rows]).toEqual([{ status: 'open', due: true, account: 'active' }]);
  });
});
