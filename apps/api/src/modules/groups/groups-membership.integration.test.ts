import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { postgresGroupsMembershipWriter } from './index';

// MOD-12-API-04 (P-0547; rules 8, 9, 17, 19; GAP-MOD12-27 to -29; TRX-332) on PostgreSQL through
// the member login: 0146's definers. Join by rule, the count in the same transaction (two joins
// for the last place make one member), leave, approve with N32, decline, remove, the owner's and
// the admins' limits, and the refusals.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !ownerUrl)('group membership through the member login', () => {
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
      await owner`DELETE FROM notifications WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const person = async (role: 'BASIC' | 'ACTIVE' | 'CLASSIC' = 'ACTIVE') => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`gmb.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    users.push(row!.id);
    if (role !== 'BASIC') {
      await setMemberRoleForTest(
        row!.id,
        role === 'ACTIVE' ? { role, grant: { source: 'badge' } } : { role, plan: 'premium' },
        ownerUrl,
      );
    }
    return row!.id;
  };
  const group = async (
    ownerId: string,
    options: { joinRule?: string; status?: string; max?: number } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, max_members, guidelines_accepted_at)
      VALUES (${ownerId}, ${`Members ${run} ${n}`.replace(/[0-9]/g, 'x')}, ${options.status ?? 'active'},
              ${options.joinRule ?? 'public'}, ${options.max ?? 500}, now())
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now())`;
    return row!.id;
  };
  const count = async (groupId: string) =>
    (await owner<{ n: number }[]>`SELECT member_count AS n FROM groups WHERE id = ${groupId}`)[0]!
      .n;
  const statusOf = async (groupId: string, userId: string) =>
    (
      await owner<{ s: string }[]>`
        SELECT status::text AS s FROM group_members WHERE group_id = ${groupId} AND user_id = ${userId}`
    )[0]?.s ?? null;
  const result = <T>(outcome: { ok: true; value: T } | { ok: false; refusal: string }) =>
    outcome.ok ? 'ok' : outcome.refusal;

  test('rule 8: public joins at once (count + 1); ask waits; a repeat answers itself; leave (count − 1) and rejoin', async () => {
    const host = await person();
    const [pub, ask] = [await group(host), await group(host, { joinRule: 'ask' })];
    const me = await person();
    const w = postgresGroupsMembershipWriter(database);
    const joined = await w.join(me, pub);
    const again = await w.join(me, pub);
    const afterJoin = await count(pub);
    const asked = await w.join(me, ask);
    const left = await w.leave(me, pub);
    const leftAgain = await w.leave(me, pub);
    const afterLeave = await count(pub);
    const rejoined = await w.join(me, pub);
    expect({
      joined: joined.ok && joined.value.status,
      again: again.ok && again.value.status,
      afterJoin,
      asked: asked.ok && asked.value.status,
      askCount: await count(ask),
      left: result(left),
      leftAgain: result(leftAgain),
      afterLeave,
      // A member who left on their own rejoins by the rule (GAP-MOD12-28).
      rejoined: rejoined.ok && rejoined.value.status,
      final: await count(pub),
    }).toEqual({
      joined: 'active',
      again: 'active',
      afterJoin: 2,
      asked: 'pending_approval',
      askCount: 1,
      left: 'ok',
      leftAgain: 'ok',
      afterLeave: 1,
      rejoined: 'active',
      final: 2,
    });
  });

  test('approve (count + 1, N32), decline (removed; may ask again), and the managers only', async () => {
    const host = await person();
    const ask = await group(host, { joinRule: 'ask' });
    const [a, b, outsider] = [await person(), await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    await w.join(a, ask);
    await w.join(b, ask);
    const byOutsider = await w.decide(outsider, ask, a, true);
    const approved = await w.decide(host, ask, a, true);
    const twice = await w.decide(host, ask, a, true);
    const declined = await w.decide(host, ask, b, false);
    const askAgain = await w.join(b, ask);
    const n32 = await owner<{ channel: string; template: string }[]>`
      SELECT channel::text AS channel, template_code AS template FROM notifications
       WHERE user_id = ${a} ORDER BY channel`;
    expect({
      byOutsider: result(byOutsider),
      approved: approved.ok && approved.value.status,
      twice: result(twice),
      declined: declined.ok && declined.value.status,
      askAgain: askAgain.ok && askAgain.value.status,
      count: await count(ask),
      n32: n32.map((r) => `${r.template}/${r.channel}`),
    }).toEqual({
      byOutsider: 'group role required',
      approved: 'active',
      twice: 'not pending',
      declined: 'removed',
      askAgain: 'pending_approval',
      count: 2,
      n32: ['N32/in_app', 'N32/push'],
    });
  });

  test('GAP-MOD12-28: a member a manager removed waits again even in a public group; GAP-MOD12-29: only the owner removes an admin; never the owner', async () => {
    const host = await person();
    const pub = await group(host);
    const [admin, admin2, m] = [await person(), await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    for (const who of [admin, admin2, m]) await w.join(who, pub);
    await owner`UPDATE group_members SET role = 'admin' WHERE group_id = ${pub} AND user_id IN (${admin}, ${admin2})`;
    const adminRemovesAdmin = await w.remove(admin, pub, admin2);
    const adminRemovesOwner = await w.remove(admin, pub, host);
    const adminRemovesMember = await w.remove(admin, pub, m);
    const ownerRemovesAdmin = await w.remove(host, pub, admin2);
    const back = await w.join(m, pub);
    const ownerLeaves = await w.leave(host, pub);
    expect({
      adminRemovesAdmin: result(adminRemovesAdmin),
      adminRemovesOwner: result(adminRemovesOwner),
      adminRemovesMember: result(adminRemovesMember),
      ownerRemovesAdmin: result(ownerRemovesAdmin),
      back: back.ok && back.value.status,
      ownerLeaves: result(ownerLeaves),
      count: await count(pub),
    }).toEqual({
      adminRemovesAdmin: 'group role required',
      adminRemovesOwner: 'owner cannot leave',
      adminRemovesMember: 'ok',
      ownerRemovesAdmin: 'ok',
      back: 'pending_approval',
      ownerLeaves: 'owner cannot leave',
      // owner and admin
      count: 2,
    });
  });

  test('refusals: blocked owner (not found, as the read), review, Black Badge, invite only, banned, paused, full', async () => {
    const host = await person();
    const [pub, review, invite, paused, tiny] = [
      await group(host),
      await group(host, { status: 'pending_review' }),
      await group(host, { joinRule: 'invite' }),
      await group(host, { status: 'paused' }),
      await group(host, { max: 2 }),
    ];
    const [me, basic, banned, late] = [
      await person(),
      await person('BASIC'),
      await person(),
      await person(),
    ];
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${host}, ${me}, 'group')`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${pub}, ${banned}, 'member', 'banned', now())`;
    const w = postgresGroupsMembershipWriter(database);
    const filler = await person();
    await w.join(filler, tiny);
    expect({
      blocked: result(await w.join(me, pub)),
      review: result(await w.join(late, review)),
      badge: result(await w.join(basic, pub)),
      invite: result(await w.join(late, invite)),
      banned: result(await w.join(banned, pub)),
      paused: result(await w.join(late, paused)),
      full: result(await w.join(late, tiny)),
      missing: result(await w.join(late, crypto.randomUUID())),
    }).toEqual({
      blocked: 'not found',
      review: 'not found',
      badge: 'badge required',
      invite: 'invite only',
      banned: 'banned',
      paused: 'group paused',
      full: 'group full',
      missing: 'not found',
    });
  });

  test('rule 9: joins racing for the last place make one member; the count never passes the cap', async () => {
    const host = await person();
    const last = await group(host, { max: 3 });
    const w = postgresGroupsMembershipWriter(database);
    const first = await person();
    await w.join(first, last);
    const racers = [await person(), await person(), await person(), await person()];
    const outcomes = await Promise.all(racers.map((who) => w.join(who, last)));
    expect({
      outcomes: outcomes.map(result).sort(),
      count: await count(last),
      active: (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM group_members WHERE group_id = ${last} AND status = 'active'`
      )[0]!.n,
    }).toEqual({
      outcomes: ['group full', 'group full', 'group full', 'ok'],
      count: 3,
      active: 3,
    });
  });

  test("remove cancels the member's own open RSVPs on this group's upcoming events, nothing else", async () => {
    const host = await person();
    const [pub, elsewhere] = [await group(host), await group(host)];
    const [gone, stays] = [await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    for (const who of [gone, stays]) {
      await w.join(who, pub);
      await w.join(who, elsewhere);
    }
    const meetup = async (groupId: string, startsIn: string) =>
      (
        await owner<{ id: string }[]>`
          INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
          SELECT 'group', 'Book swap', ${host}, v.id, ${groupId},
                 now() + ${startsIn}::interval, now() + ${startsIn}::interval + interval '2 hours', 'scheduled'
            FROM venues v ORDER BY v.id LIMIT 1
          RETURNING id::text AS id`
      )[0]!.id;
    const [upcoming, closedOne, past, other] = [
      await meetup(pub, '1 day'),
      await meetup(pub, '2 days'),
      await meetup(pub, '-3 hours'),
      await meetup(elsewhere, '1 day'),
    ];
    const rsvp = (meetupId: string, userId: string, status: string) =>
      owner`INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${meetupId}, ${userId}, ${status}::rsvp_status_t)`;
    await rsvp(upcoming, gone, 'going');
    await rsvp(upcoming, stays, 'going');
    await rsvp(closedOne, gone, 'declined');
    await rsvp(past, gone, 'going');
    await rsvp(other, gone, 'maybe');
    const removed = await w.remove(host, pub, gone);
    const rows = await owner<{ m: string; u: string; s: string; answered: boolean }[]>`
      SELECT meetup_id::text AS m, user_id::text AS u, status::text AS s,
             responded_at IS NOT NULL AS answered
        FROM meetup_rsvps WHERE meetup_id IN (${upcoming}, ${closedOne}, ${past}, ${other})`;
    const of = (m: string, u: string) => {
      const row = rows.find((r) => r.m === m && r.u === u);
      return row ? `${row.s}${row.answered ? '+at' : ''}` : null;
    };
    expect({
      removed: result(removed),
      upcoming: of(upcoming, gone),
      othersUntouched: of(upcoming, stays),
      alreadyClosed: of(closedOne, gone),
      past: of(past, gone),
      otherGroup: of(other, gone),
    }).toEqual({
      removed: 'ok',
      upcoming: 'cancelled+at',
      othersUntouched: 'going',
      alreadyClosed: 'declined',
      past: 'going',
      otherGroup: 'maybe',
    });
  });

  test("mute: the member's own active membership only", async () => {
    const host = await person();
    const pub = await group(host);
    const me = await person();
    const w = postgresGroupsMembershipWriter(database);
    const before = await w.mute(me, pub, true);
    await w.join(me, pub);
    const muted = await w.mute(me, pub, true);
    expect({ before, muted: muted?.muted, status: await statusOf(pub, me) }).toEqual({
      before: null,
      muted: true,
      status: 'active',
    });
  });
});
