import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest, withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { postgresGroupsReader, postgresGroupsWriter } from './index';

// MOD-12-API-03 (P-0545; rules 2, 3, 5–7; TRX-330) on PostgreSQL through the member login:
// create_group() writes the group in review, its owner, rules and review case once; holds
// `groups.own_max` of the member's role, also against two creates at once; answers the name CHECK
// as a refusal; and a new group is not listed until approved (rule 6).

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !ownerUrl)('create_group() through the member login', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let n = 0;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM moderation_cases WHERE source_table = 'groups' AND subject_user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM group_rules WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const member = async (role: 'ACTIVE' | 'CLASSIC' | 'SUPER') => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`gcr.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    users.push(row!.id);
    await setMemberRoleForTest(
      row!.id,
      role === 'ACTIVE'
        ? { role, grant: { source: 'badge' } }
        : { role, plan: role === 'SUPER' ? 'gold' : 'premium' },
      ownerUrl,
    );
    return row!.id;
  };
  const input = (name: string, rules: string[] = []) => ({
    name,
    topic: 'books',
    join_rule: 'ask' as const,
    post_rule: 'premium_plus' as const,
    rules,
  });

  test('rules 5–7: in review, with its owner, rules in order and a group_review case due after media.review_sla_hours', async () => {
    const me = await member('CLASSIC');
    const writer = postgresGroupsWriter(database);
    const created = await writer.create(
      me,
      input('Readers circle', ['Be kind', "Quote 'well'", 'No "spam"']),
    );
    expect(created.ok).toBe(true);
    const id = created.ok ? created.groupId : '';
    const [group] = await owner<Record<string, unknown>[]>`
      SELECT status::text AS status, member_count, join_rule::text AS join_rule, topic,
             guidelines_accepted_at IS NOT NULL AS confirmed, slug ~ '^readers-circle-[0-9a-f]{8}$' AS slug
        FROM groups WHERE id = ${id}`;
    const members = await owner<Record<string, unknown>[]>`
      SELECT user_id::text AS user_id, role::text AS role, status::text AS status,
             joined_at IS NOT NULL AS joined FROM group_members WHERE group_id = ${id}`;
    const rules = await owner<{ position: number; text: string }[]>`
      SELECT position::int AS position, text FROM group_rules WHERE group_id = ${id} ORDER BY position`;
    const [review] = await owner<Record<string, unknown>[]>`
      SELECT kind::text AS kind, status::text AS status, subject_user_id::text AS subject,
             round(extract(epoch FROM sla_due_at - created_at) / 3600)::int AS hours,
             (SELECT coalesce((value #>> '{}')::int, 24) FROM remote_config WHERE key = 'media.review_sla_hours') AS expected
        FROM moderation_cases WHERE source_table = 'groups' AND source_id = ${id}`;
    const listed = (
      await postgresGroupsReader(database).list(me, { mode: 'search', q: 'Readers' }, undefined, 21)
    ).map((r) => r.id);
    expect({
      group: { ...group },
      members: members.map((m) => ({ ...m })),
      rules: rules.map((r) => ({ ...r })),
      review: { ...review, onTime: review?.hours === review?.expected },
      listed: listed.includes(id),
    }).toEqual({
      group: {
        status: 'pending_review',
        member_count: 1,
        join_rule: 'ask',
        topic: 'books',
        confirmed: true,
        slug: true,
      },
      members: [{ user_id: me, role: 'owner', status: 'active', joined: true }],
      rules: [
        { position: 1, text: 'Be kind' },
        { position: 2, text: "Quote 'well'" },
        { position: 3, text: 'No "spam"' },
      ],
      review: expect.objectContaining({
        kind: 'group_review',
        status: 'queued',
        subject: me,
        onTime: true,
      }),
      // Rule 6: hidden from lists until approved.
      listed: false,
    });
  });

  test('rule 2: groups.own_max of the role, read in the database: Premium owns one, Free none; two at once make one', async () => {
    const premium = await member('CLASSIC');
    const free = await member('ACTIVE');
    const racer = await member('CLASSIC');
    const writer = postgresGroupsWriter(database);
    const first = await writer.create(premium, input('First circle'));
    const second = await writer.create(premium, input('Second circle'));
    const none = await writer.create(free, input('Free circle'));
    const both = await Promise.all([
      writer.create(racer, input('Race one')),
      writer.create(racer, input('Race two')),
    ]);
    const [owned] = await owner<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM groups WHERE owner_id = ${racer}`;
    expect({
      first: first.ok,
      second: second.ok ? 'ok' : second.refusal,
      none: none.ok ? 'ok' : none.refusal,
      both: both.map((r) => (r.ok ? 'ok' : r.refusal)).sort(),
      owned: owned!.n,
    }).toEqual({
      first: true,
      second: 'own_limit',
      none: 'own_limit',
      both: ['ok', 'own_limit'],
      owned: 1,
    });
  });

  test('rule 3: a name the contact CHECK refuses is a refusal, never an error; Gold owns more than one', async () => {
    const gold = await member('SUPER');
    const writer = postgresGroupsWriter(database);
    const refused = await writer.create(gold, input('Call 0803 123 4567'));
    const one = await writer.create(gold, input('Gold one'));
    const two = await writer.create(gold, input('Gold two'));
    expect([refused.ok ? 'ok' : refused.refusal, one.ok, two.ok]).toEqual([
      'name_contact',
      true,
      true,
    ]);
  });

  // Review of #536 (reviewer-agent, 15 Dec 2026): the six mutants the tests above let through.

  /** Runs create_group() as `memberId` through app_api in an open transaction on its own connection. */
  const openCreate = (memberId: string, name: string) => {
    const conn = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    const outcome = conn
      .begin(async (tx) => {
        await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        started();
        await tx`SELECT create_group(${memberId}::uuid, ${name}, NULL, 'books', NULL,
                                     'ask'::group_join_rule_t, 'premium_plus'::group_post_rule_t, '{}'::text[])`;
        await held;
      })
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'error',
      )
      .finally(() => conn.end());
    return { ready, release, outcome };
  };

  test('the per-member lock: a second create waits for the first and then sees its group (own_max 1)', async () => {
    const racer = await member('CLASSIC');
    const first = openCreate(racer, 'Locked one');
    await first.ready;
    // Let the first call take the lock and write before the second starts.
    await Bun.sleep(300);
    const second = openCreate(racer, 'Locked two');
    await second.ready;
    second.release();
    const waited = await Promise.race([
      second.outcome.then(() => 'finished'),
      Bun.sleep(500).then(() => 'waiting'),
    ]);
    first.release();
    expect({
      waited,
      outcomes: [await first.outcome, await second.outcome],
      owned: (
        await owner<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM groups WHERE owner_id = ${racer}`
      )[0]!.n,
    }).toEqual({ waited: 'waiting', outcomes: ['ok', '53400'], owned: 1 });
  });

  test('own_max: no row for the role refuses; a JSON null is unlimited; soft-deleted groups do not count', async () => {
    const writer = postgresGroupsWriter(database);
    const [noRow, unlimited, deleter] = [
      await member('CLASSIC'),
      await member('SUPER'),
      await member('CLASSIC'),
    ];
    const [saved] = await owner<{ row: Record<string, unknown> }[]>`
      SELECT to_jsonb(re) AS row FROM role_entitlements re
       WHERE role = 'CLASSIC' AND entitlement_key = 'groups.own_max'`;
    await owner`DELETE FROM role_entitlements WHERE role = 'CLASSIC' AND entitlement_key = 'groups.own_max'`;
    let refused: string;
    try {
      const r = await writer.create(noRow, input('Rowless circle'));
      refused = r.ok ? 'ok' : r.refusal;
    } finally {
      await owner`
        INSERT INTO role_entitlements
        SELECT * FROM jsonb_populate_record(NULL::role_entitlements, ${owner.json(saved!.row as never)})`;
    }
    const many: boolean[] = [];
    try {
      await owner`UPDATE role_entitlements SET value = '1'::jsonb
                   WHERE role = 'SUPER' AND entitlement_key = 'groups.own_max'`;
      many.push((await writer.create(unlimited, input('Gold first'))).ok);
      await owner`UPDATE role_entitlements SET value = 'null'::jsonb
                   WHERE role = 'SUPER' AND entitlement_key = 'groups.own_max'`;
      // Already at what a numeric limit of 1 would allow: null lets more through.
      many.push((await writer.create(unlimited, input('Gold second'))).ok);
      many.push((await writer.create(unlimited, input('Gold third'))).ok);
    } finally {
      await owner`UPDATE role_entitlements SET value = '10'::jsonb
                   WHERE role = 'SUPER' AND entitlement_key = 'groups.own_max'`;
    }
    const kept = await writer.create(deleter, input('Deleted circle'));
    await owner`UPDATE groups SET status = 'deleted', deleted_at = now() WHERE owner_id = ${deleter}`;
    const again = await writer.create(deleter, input('Fresh circle'));
    expect({
      refused,
      many,
      kept: kept.ok,
      again: again.ok ? 'ok' : again.refusal,
    }).toEqual({ refused: 'own_limit', many: [true, true, true], kept: true, again: 'ok' });
  });

  test('the review case: due after media.review_sla_hours as set (not a fixed 24), priority 3', async () => {
    const me = await member('CLASSIC');
    const writer = postgresGroupsWriter(database);
    const created = await withRemoteConfigForTest(
      { 'media.review_sla_hours': 7 },
      () => writer.create(me, input('Timely circle')),
      ownerUrl,
    );
    const id = created.ok ? created.groupId : '';
    const [review] = await owner<{ hours: number; priority: number }[]>`
      SELECT round(extract(epoch FROM sla_due_at - created_at) / 3600)::int AS hours,
             priority::int AS priority
        FROM moderation_cases WHERE source_table = 'groups' AND source_id = ${id}`;
    expect({ ...review }).toEqual({ hours: 7, priority: 3 });
  });
});
