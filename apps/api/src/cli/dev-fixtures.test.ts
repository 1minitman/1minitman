import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { entitlementCacheKey } from '@1minitman/entitlements';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import {
  DEFAULT_MEMBER,
  DEFAULT_PARTNER,
  FIXTURE_GROUP_NAME,
  runDevFixtures,
} from './dev-fixtures';
import { runDevSend } from './dev-send';
import type { Io } from './local-tools';

// The Maestro fixtures and the send (P-0928, TRX-703). The refusals need no services; the rest
// writes members under @example.test addresses unique to the run and removes them afterwards.

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && ownerUrl && redisUrl);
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

/** Both commands, each with the arguments it needs to reach its guards. */
const COMMANDS = [
  {
    name: 'dev-fixtures',
    run: (argv: string[], source: Record<string, string | undefined>, io: Io, env?: string) =>
      runDevFixtures(
        argv,
        source,
        io,
        () => new Date(),
        async () => env ?? 'local',
      ),
    ok: [] as string[],
    addresses: (address: string) => [
      ['--member', address],
      ['--partner', address],
    ],
  },
  {
    name: 'dev-send',
    run: (argv: string[], source: Record<string, string | undefined>, io: Io, env?: string) =>
      runDevSend(argv, source, io, async () => env ?? 'local'),
    ok: ['--body', 'hi'],
    addresses: (address: string) => [
      ['--from', address, '--body', 'hi'],
      ['--to', address, '--body', 'hi'],
    ],
  },
];

describe.each(COMMANDS)('$name refusals (P-0928)', (command) => {
  test('an address outside @example.test: exit 2, nothing on stdout', async () => {
    for (const address of ['someone@gmail.com', 'dev@console.test', 'a@example.com', '']) {
      for (const argv of command.addresses(address)) {
        const { io, out, err } = capture();
        expect(await command.run(argv, LOCAL_SOURCE, io)).toBe(2);
        expect(out).toEqual([]);
        expect(err.join('\n')).toContain('is not an @example.test address');
      }
    }
  });

  test('outside APP_ENV=local: exit 1 before any connection', async () => {
    for (const appEnv of ['staging', 'production', 'dev', undefined]) {
      const { io, out, err } = capture();
      const source = {
        ...LOCAL_SOURCE,
        APP_ENV: appEnv,
        DATABASE_URL: 'postgres://x@db.invalid/x',
      };
      expect(await command.run(command.ok, source, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('this tool runs only with APP_ENV=local');
    }
  });

  test('P-1437, P-1438: --warning and --age-check are refused outside APP_ENV=local too, before any connection', async () => {
    for (const appEnv of ['staging', 'production', 'test', undefined]) {
      const { io, out, err } = capture();
      const source = {
        ...LOCAL_SOURCE,
        APP_ENV: appEnv,
        DATABASE_URL: 'postgres://x@db.invalid/x',
      };
      expect(await runDevFixtures(['--warning', '--age-check'], source, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('this tool runs only with APP_ENV=local');
    }
  });

  test('any database or Redis URL that is not on this machine: exit 1', async () => {
    const remote = {
      DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
      ADMIN_DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
      DATABASE_MIGRATION_URL: 'postgres://u:p@db.example.com:5432/db',
      REDIS_URL: 'redis://cache.example.com:6379',
    } as const;
    for (const [name, url] of Object.entries(remote)) {
      const { io, out, err } = capture();
      expect(await command.run(command.ok, { ...LOCAL_SOURCE, [name]: url }, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain(`refused: ${name} points at`);
    }
    const { io, err } = capture();
    const { DATABASE_MIGRATION_URL: _owner, ...noOwner } = LOCAL_SOURCE;
    expect(await command.run(command.ok, noOwner, io)).toBe(1);
    expect(err.join('\n')).toContain('DATABASE_MIGRATION_URL is not set');
  });

  test('a database that reports a hosted environment: exit 1', async () => {
    for (const reported of ['staging', 'production', '']) {
      const { io, out, err } = capture();
      expect(await command.run(command.ok, LOCAL_SOURCE, io, reported)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('refused: the database reports app_env()');
    }
  });
});

test('the defaults are synthetic, and the two members must differ', async () => {
  expect(DEFAULT_MEMBER).toEndWith('@example.test');
  expect(DEFAULT_PARTNER).toEndWith('@example.test');
  const { io, out } = capture();
  expect(
    await runDevFixtures(
      ['--member', 'same@example.test', '--partner', 'SAME@example.test'],
      LOCAL_SOURCE,
      io,
    ),
  ).toBe(2);
  expect(out).toEqual([]);
  const bad = capture();
  expect(await runDevFixtures(['--billing', 'expired'], LOCAL_SOURCE, bad.io)).toBe(2);
  expect(bad.err.join('\n')).toContain('--billing takes active, cancelled, grace or trialing');
  // P-0973's options: bounded counts, a tag for the candidates, photos or pending media.
  for (const [argv, message] of [
    [['--photos', '7'], '--photos takes 2..6'],
    [['--photos', '3', '--pending-media'], 'not with --pending-media'],
    [['--candidates', '3'], 'need --tag'],
    [['--incoming-like'], 'need --tag'],
    [['--candidates', '3', '--tag', 'Bad-Tag'], 'need --tag'],
    [['--candidates', '11', '--tag', 'ok'], '--candidates takes 1..10'],
    [['--candidates', '0', '--tag', 'ok'], '--candidates takes 1..10'],
  ] as const) {
    const refused = capture();
    expect([argv, await runDevFixtures([...argv], LOCAL_SOURCE, refused.io)]).toEqual([argv, 2]);
    expect(refused.err.join('\n')).toContain(message);
    expect(refused.out).toEqual([]);
  }
  const empty = capture();
  expect(await runDevSend([], LOCAL_SOURCE, empty.io)).toBe(2);
  expect(empty.err.join('\n')).toContain('--body is empty');
});

describe.skipIf(!ready)('dev-fixtures and dev-send on PostgreSQL (P-0928)', () => {
  let admin: Database;
  let owner: postgres.Sql;
  let redis: RedisClient;
  let subscriber: RedisClient;
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  const member = `fix.member.${run}@example.test`;
  const partner = `fix.partner.${run}@example.test`;
  const source = { ...process.env, APP_ENV: 'local' };
  // P-0973's runs use a member of their own, so --photos is not met by --pending-media's slots.
  const journeyMember = `fix.journey.${run}@example.test`;
  const journeyPartner = `fix.jpartner.${run}@example.test`;

  const fixtures = async () => {
    const { io, out, err } = capture();
    const code = await runDevFixtures(['--member', member, '--partner', partner], source, io);
    const ids = /conversation ([0-9a-f-]{36}).*group ([0-9a-f-]{36})/.exec(err.join('\n'));
    return { code, out, err, conversation: ids?.[1], group: ids?.[2] };
  };

  beforeAll(async () => {
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    // The messages are readable by the owner only (the admin role has no grant on them).
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    redis = new RedisClient(redisUrl!);
    subscriber = new RedisClient(redisUrl!);
  });

  afterAll(async () => {
    try {
      await withSharedTablesLock(async () => {
        const ids = (
          await owner<{ id: string }[]>`SELECT id::text AS id FROM users
             WHERE email IN (${member}, ${partner}, ${journeyMember}, ${journeyPartner})
                OR email LIKE ${`%.${run}@example.test`}`
        ).map((row) => row.id);
        if (ids.length === 0) return;
        await owner`DELETE FROM profile_media WHERE user_id = ANY(${ids}::uuid[])`;
        await owner`DELETE FROM media_assets WHERE user_id = ANY(${ids}::uuid[])`;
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
    subscriber.close();
    redis.close();
    await admin.close();
  });

  test('writes two Premium members, their conversation and a group, each with a first message', async () => {
    const first = await fixtures();
    expect(first.code).toBe(0);
    expect(first.out).toHaveLength(1);
    expect(first.out[0]).toStartWith('oneminitman://dev-session?rt=');
    expect(first.err.join('\n')).toContain('(new)');

    const rows = await admin.db.execute<{ role: string; verified: boolean }>(sql`
      SELECT role::text AS role, is_verified AS verified FROM users
       WHERE email IN (${member}, ${partner}) ORDER BY email`);
    expect(rows.map((row) => row.role)).toEqual(['CLASSIC', 'CLASSIC']);
    expect(rows.every((row) => row.verified)).toBe(true);
    const [tips] = await owner<{ done: boolean }[]>`
      SELECT s.coach_tips_done_at IS NOT NULL AS done FROM user_settings s
        JOIN users u ON u.id = s.user_id WHERE u.email = ${member}`;
    expect(tips?.done).toBe(true);
    const [chat] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${first.conversation!}`;
    expect(chat!.n).toBe(1);
    const [group] = await owner<{ name: string; members: number; messages: number }[]>`
      SELECT g.name,
             (SELECT count(*)::int FROM group_members m WHERE m.group_id = g.id AND m.status = 'active') AS members,
             (SELECT count(*)::int FROM group_messages m WHERE m.group_id = g.id) AS messages
        FROM groups g WHERE g.id = ${first.group!}`;
    expect(group).toEqual({ name: FIXTURE_GROUP_NAME, members: 2, messages: 1 });

    // Run again: the same rows, a fresh session.
    const again = await fixtures();
    expect(again.code).toBe(0);
    expect(again.conversation).toBe(first.conversation);
    expect(again.group).toBe(first.group);
    expect(again.out[0]).not.toBe(first.out[0]);
  });

  test("dev-send writes through the API's send and announces it on the member's channel", async () => {
    const { conversation } = await fixtures();
    const [row] = await admin.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM users WHERE email = ${member}`,
    );
    const frames: string[] = [];
    await subscriber.subscribe(`ch:user:${row!.id}`, (message) => frames.push(message));

    const { io, out } = capture();
    const code = await runDevSend(
      ['--from', partner, '--to', member, '--body', 'A live one'],
      source,
      io,
    );
    expect(code).toBe(0);
    const [sent] = await owner<{ body: string; conversation_id: string }[]>`
      SELECT body, conversation_id::text AS conversation_id FROM messages WHERE id = ${out[0]!}`;
    expect(sent).toEqual({ body: 'A live one', conversation_id: conversation! });
    for (let i = 0; i < 50 && frames.length === 0; i += 1) await Bun.sleep(20);
    expect(JSON.parse(frames[0]!)).toMatchObject({
      type: 'message.new',
      data: { message: { id: out[0] } },
    });
  });

  test('as a process, stdout is the session link alone (the logs stay off it)', async () => {
    await fixtures();
    const child = Bun.spawn(
      ['bun', 'src/cli/dev-fixtures.ts', '--member', member, '--partner', partner],
      { cwd: `${import.meta.dir}/../..`, env: source, stdout: 'pipe', stderr: 'pipe' },
    );
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(stdout).toStartWith('oneminitman://dev-session?rt=');
  });

  test('--billing writes a sandbox web plan with two payments; cancelled sets it to end (P-0931)', async () => {
    const run1 = capture();
    expect(
      await runDevFixtures(
        ['--member', member, '--partner', partner, '--billing', 'cancelled'],
        source,
        run1.io,
      ),
    ).toBe(0);
    const plan = async () =>
      owner<{ cancel: boolean; env: string; provider: string; payments: number }[]>`
        SELECT s.cancel_at_period_end AS cancel, s.environment AS env, s.provider::text AS provider,
               (SELECT count(*)::int FROM transactions t WHERE t.subscription_id = s.id) AS payments
          FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE u.email = ${member}`;
    expect([...(await plan())]).toEqual([
      { cancel: true, env: 'sandbox', provider: 'flutterwave', payments: 2 },
    ]);
    const run2 = capture();
    expect(
      await runDevFixtures(
        ['--member', member, '--partner', partner, '--billing', 'active'],
        source,
        run2.io,
      ),
    ).toBe(0);
    expect([...(await plan())]).toEqual([
      { cancel: false, env: 'sandbox', provider: 'flutterwave', payments: 2 },
    ]);
  });

  test("--billing drops the member's cached entitlements, so the next read sees the plan (P-0947)", async () => {
    // The member exists after one plain run (the earlier tests may be skipped with -t).
    expect((await fixtures()).code).toBe(0);
    const [row] = await owner<
      { id: string }[]
    >`SELECT id::text AS id FROM users WHERE email = ${member}`;
    const key = entitlementCacheKey(row!.id);
    await redis.set(key, '{"stale":true}');
    const { io } = capture();
    expect(
      await runDevFixtures(
        ['--member', member, '--partner', partner, '--billing', 'active'],
        source,
        io,
      ),
    ).toBe(0);
    expect(await redis.get(key)).toBeNull();
  });

  test('--pending-media seeds a main photo and one waiting for the plan; a re-run keeps them (P-0948)', async () => {
    const slots = async () =>
      owner<{ position: number; main: boolean; hidden: string | null }[]>`
        SELECT pm.position, pm.is_main AS main, pm.hidden_reason AS hidden
          FROM profile_media pm JOIN users u ON u.id = pm.user_id
         WHERE u.email = ${member} ORDER BY pm.position`;
    for (let run = 0; run < 2; run += 1) {
      const { io, err } = capture();
      expect(
        await runDevFixtures(
          ['--member', member, '--partner', partner, '--pending-media'],
          source,
          io,
        ),
      ).toBe(0);
      expect(err.join('\n')).toContain(
        run === 0 ? 'the second waiting for the plan' : 'media: kept',
      );
      expect([...(await slots())]).toEqual([
        { position: 1, main: true, hidden: null },
        { position: 2, main: false, hidden: 'pending_upgrade' },
      ]);
    }
  });

  test('--candidates writes members the deck shows; --incoming-like one who liked the member; --photos the slots (P-0973)', async () => {
    const { io, err } = capture();
    expect(
      await runDevFixtures(
        [
          '--member',
          journeyMember,
          '--partner',
          journeyPartner,
          '--tag',
          run,
          '--candidates',
          '3',
          '--incoming-like',
          '--photos',
          '3',
        ],
        source,
        io,
      ),
    ).toBe(0);
    const text = err.join('\n');
    const candidates = /candidates ([0-9a-f,-]+)/.exec(text)?.[1]?.split(',') ?? [];
    const liker = /liker ([0-9a-f-]{36})/.exec(text)?.[1];
    expect(candidates).toHaveLength(3);
    expect(text).toContain('media: 3 photo slots');
    const [me] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM users WHERE email = ${journeyMember}`;

    // The member's own deck (the function D1 reads), in the member's context.
    const deck = await owner.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${me!.id}, true)`;
      return tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM discovery_candidates(${me!.id}::uuid, 'for_you', 50, false)`;
    });
    const shown = new Set(deck.map((row) => row.user_id));
    expect(candidates.filter((id) => !shown.has(id))).toEqual([]);

    // Each candidate has an approved main photo, as D1's card reads it.
    const photos = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
       WHERE pm.user_id = ANY(${[...candidates, liker!]}::uuid[]) AND pm.is_main
         AND a.status = 'active' AND a.moderation_status = 'approved'`;
    expect(photos[0]!.n).toBe(4);

    // The liker's live like of the member: what D7's received tab lists.
    const likes = await owner<{ kind: string }[]>`
      SELECT kind::text AS kind FROM reactions
       WHERE actor_id = ${liker!}::uuid AND target_id = ${me!.id}::uuid AND undone_at IS NULL`;
    expect([...likes]).toEqual([{ kind: 'like' }]);

    const slots = await owner<{ position: number; main: boolean; hidden: string | null }[]>`
      SELECT position, is_main AS main, hidden_reason AS hidden FROM profile_media
       WHERE user_id = ${me!.id}::uuid ORDER BY position`;
    expect([...slots]).toEqual([
      { position: 1, main: true, hidden: null },
      { position: 2, main: false, hidden: null },
      { position: 3, main: false, hidden: null },
    ]);
  });

  test('dev-send refuses members with no conversation between them', async () => {
    const { io, err } = capture();
    expect(
      await runDevSend(
        ['--from', `nobody.${run}@example.test`, '--to', member, '--body', 'hi'],
        source,
        io,
      ),
    ).toBe(1);
    expect(err.join('\n')).toContain('is not a member here');
  });
});
