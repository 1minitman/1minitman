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

  test('rule 17: leave sets left with its left_at and lowers the count once; a pending request withdrawn leaves the count alone', async () => {
    const host = await person();
    const [pub, ask] = [await group(host), await group(host, { joinRule: 'ask' })];
    const me = await person();
    const w = postgresGroupsMembershipWriter(database);
    await w.join(me, pub);
    await w.join(me, ask);
    const before = [await count(pub), await count(ask)];
    const left = await w.leave(me, pub);
    const again = await w.leave(me, pub);
    const withdrawn = await w.leave(me, ask);
    const [row] = await owner<{ left_at: Date | null }[]>`
      SELECT left_at FROM group_members WHERE group_id = ${pub} AND user_id = ${me}`;
    expect({
      before,
      left: [result(left), result(again)],
      withdrawn: result(withdrawn),
      status: [await statusOf(pub, me), await statusOf(ask, me)],
      leftAt: row!.left_at instanceof Date,
      after: [await count(pub), await count(ask)],
    }).toEqual({
      before: [2, 1],
      left: ['ok', 'ok'],
      withdrawn: 'ok',
      status: ['left', 'left'],
      leftAt: true,
      after: [1, 1],
    });
  });

  test('P-1019 (0296): approving a banned or suspended member is refused as across a block; a restricted or deletion-pending one is approved; a decline is unchanged', async () => {
    const host = await person();
    const ask = await group(host, { joinRule: 'ask' });
    const w = postgresGroupsMembershipWriter(database);
    const outcome = async (status: string) => {
      const who = await person();
      await w.join(who, ask);
      await owner`
        UPDATE users SET status = ${status}::account_status_t, first_name = coalesce(first_name, 'Synthetic'),
               deletion_scheduled_for = CASE WHEN ${status} = 'deletion_pending'
                                             THEN now() + interval '14 days' END
         WHERE id = ${who}`;
      const decided = await w.decide(host, ask, who, true);
      return decided.ok ? decided.value.status : result(decided);
    };
    expect({
      banned: await outcome('banned'),
      suspended: await outcome('suspended'),
      restricted: await outcome('restricted'),
      deletionPending: await outcome('deletion_pending'),
    }).toEqual({
      banned: 'not found',
      suspended: 'not found',
      restricted: 'active',
      deletionPending: 'active',
    });
    // A decline is not a reach: a banned member's request is still declined.
    const declinedBanned = await person();
    await w.join(declinedBanned, ask);
    await owner`UPDATE users SET status = 'banned', first_name = coalesce(first_name, 'Synthetic') WHERE id = ${declinedBanned}`;
    const declined = await w.decide(host, ask, declinedBanned, false);
    expect(declined.ok && declined.value.status).toBe('removed');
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
    const n32 = await owner<{ channel: string; template: string; params: string[] }[]>`
      SELECT channel::text AS channel, template_code AS template,
             (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(params) AS k) AS params
        FROM notifications
       WHERE user_id = ${a} ORDER BY channel`;
    expect({
      byOutsider: result(byOutsider),
      approved: approved.ok && approved.value.status,
      twice: result(twice),
      declined: declined.ok && declined.value.status,
      askAgain: askAgain.ok && askAgain.value.status,
      count: await count(ask),
      n32: n32.map((r) => `${r.template}/${r.channel}`),
      // The copy's argument (TRX-176): a row without `group` fails delivery (render_failed).
      n32Params: [...new Set(n32.map((r) => r.params.join(',')))],
    }).toEqual({
      byOutsider: 'group role required',
      approved: 'active',
      twice: 'not pending',
      declined: 'removed',
      askAgain: 'pending_approval',
      count: 2,
      n32: ['N32/in_app', 'N32/push'],
      n32Params: ['group,group_id'],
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

  test('a block never shields from moderation: the owner removes a member who blocked them, an admin declines a requester who blocked them; approval across a block is refused', async () => {
    const host = await person();
    const [pub, ask] = [await group(host), await group(host, { joinRule: 'ask' })];
    const [admin, m, r, r2] = [await person(), await person(), await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    for (const who of [admin, m]) await w.join(who, pub);
    await w.join(admin, ask);
    await w.decide(host, ask, admin, true);
    await owner`UPDATE group_members SET role = 'admin' WHERE group_id = ${ask} AND user_id = ${admin}`;
    await w.join(r, ask);
    await w.join(r2, ask);
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${m}, ${host}, 'group'), (${r}, ${admin}, 'group'), (${r2}, ${admin}, 'group')`;
    const removed = await w.remove(host, pub, m);
    const declined = await w.decide(admin, ask, r, false);
    const approved = await w.decide(admin, ask, r2, true);
    expect({
      removed: result(removed),
      m: await statusOf(pub, m),
      pubCount: await count(pub),
      declined: declined.ok && declined.value.status,
      // Across the block the answer names no one (rule 19).
      seen: [removed.ok && removed.value.nickname, declined.ok && declined.value.nickname],
      r: await statusOf(ask, r),
      approved: result(approved),
      r2: await statusOf(ask, r2),
      askCount: await count(ask),
    }).toEqual({
      removed: 'ok',
      m: 'removed',
      // owner and admin
      pubCount: 2,
      declined: 'removed',
      seen: [null, null],
      r: 'removed',
      approved: 'not found',
      r2: 'pending_approval',
      askCount: 2,
    });
  });

  test('refusals: a group the read hides is not found (blocked owner, review; invite-only and paused to an outsider, P-1018); Black Badge, banned, full; an invitee and a former member keep their answers', async () => {
    const host = await person();
    const [pub, review, invite, paused, tiny] = [
      await group(host),
      await group(host, { status: 'pending_review' }),
      await group(host, { joinRule: 'invite' }),
      await group(host, { status: 'paused' }),
      await group(host, { max: 2 }),
    ];
    const [me, basic, banned, late, invitee, former] = [
      await person(),
      await person('BASIC'),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    // P-1018: the read shows the invite-only group to its invitee and the paused one to a former
    // member, so they keep the reasons; an outsider is told nothing.
    await owner`INSERT INTO group_invites (group_id, inviter_id, invitee_id) VALUES (${invite}, ${host}, ${invitee})`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${paused}, ${former}, 'member', 'left', now())`;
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
      invitee: result(await w.join(invitee, invite)),
      banned: result(await w.join(banned, pub)),
      paused: result(await w.join(late, paused)),
      formerPaused: result(await w.join(former, paused)),
      full: result(await w.join(late, tiny)),
      missing: result(await w.join(late, crypto.randomUUID())),
    }).toEqual({
      blocked: 'not found',
      review: 'not found',
      badge: 'badge required',
      invite: 'not found',
      invitee: 'invite only',
      banned: 'banned',
      paused: 'not found',
      formerPaused: 'group paused',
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

  // A join on its own connection as the member login, held open until released.
  const openJoin = (memberId: string, groupId: string) => {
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
        await tx`SELECT join_group(${memberId}::uuid, ${groupId}::uuid)`;
        await held;
      })
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? 'error',
      )
      .finally(() => conn.end());
    return { ready, release, outcome };
  };

  test('rule 9 at cap − 1: a second join waits on the group lock and then finds the group full', async () => {
    const host = await person();
    const last = await group(host, { max: 3 });
    const w = postgresGroupsMembershipWriter(database);
    await w.join(await person(), last);
    const [a, b] = [await person(), await person()];
    const first = openJoin(a, last);
    await first.ready;
    // Let the first join take the lock and write before the second starts.
    await Bun.sleep(300);
    const second = openJoin(b, last);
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
      count: await count(last),
      a: await statusOf(last, a),
      b: await statusOf(last, b),
    }).toEqual({ waited: 'waiting', outcomes: ['ok', '53400'], count: 3, a: 'active', b: null });
  });

  test('managers only: a plain member and a former admin (left, removed) neither decide nor remove; withdrawing a request keeps the count', async () => {
    const host = await person();
    const ask = await group(host, { joinRule: 'ask' });
    const [plain, leftAdmin, removedAdmin, other, requester, withdrawer] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const w = postgresGroupsMembershipWriter(database);
    for (const who of [plain, leftAdmin, removedAdmin, other]) {
      await w.join(who, ask);
      await w.decide(host, ask, who, true);
    }
    await owner`
      UPDATE group_members SET role = 'admin'
       WHERE group_id = ${ask} AND user_id IN (${leftAdmin}, ${removedAdmin})`;
    await w.leave(leftAdmin, ask);
    await w.remove(host, ask, removedAdmin);
    await w.join(requester, ask);
    await w.join(withdrawer, ask);
    const before = await count(ask);
    const withdrawn = await w.leave(withdrawer, ask);
    expect({
      withdrawn: result(withdrawn),
      withdrawer: await statusOf(ask, withdrawer),
      countAfterWithdraw: (await count(ask)) - before,
      plainDecides: result(await w.decide(plain, ask, requester, true)),
      plainRemoves: result(await w.remove(plain, ask, other)),
      leftDecides: result(await w.decide(leftAdmin, ask, requester, false)),
      leftRemoves: result(await w.remove(leftAdmin, ask, other)),
      removedDecides: result(await w.decide(removedAdmin, ask, requester, true)),
      removedRemoves: result(await w.remove(removedAdmin, ask, other)),
      requester: await statusOf(ask, requester),
      other: await statusOf(ask, other),
      // owner, plain, other
      count: await count(ask),
    }).toEqual({
      withdrawn: 'ok',
      withdrawer: 'left',
      countAfterWithdraw: 0,
      plainDecides: 'group role required',
      plainRemoves: 'group role required',
      leftDecides: 'group role required',
      leftRemoves: 'group role required',
      removedDecides: 'group role required',
      removedRemoves: 'group role required',
      requester: 'pending_approval',
      other: 'active',
      count: 3,
    });
  });

  // P-1069 (TRX-845; P-1068 survey): decide_join_request() and join_group() both take the group
  // row lock before the cap (0296:292, 314; 0295). The owner approves a request while another
  // member joins, both for the last seat.
  test('the seat cap under a race: the owner approves a request while another member joins, one seat left; one gets it, the other is group full (P-1069)', async () => {
    const host = await person();
    const g = await group(host, { joinRule: 'ask', max: 2 });
    const [asker, joiner] = [await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    await w.join(asker, g);
    // Open the group, so the other member's join is a join at once and not a request.
    await owner`UPDATE groups SET join_rule = 'public' WHERE id = ${g}`;
    const [decided, joined] = await Promise.all([
      w.decide(host, g, asker, true),
      w.join(joiner, g),
    ]);
    const statuses = [await statusOf(g, asker), await statusOf(g, joiner)];
    expect({
      outcomes: [result(decided), result(joined)].sort(),
      count: await count(g),
      oneActive: statuses.filter((s) => s === 'active').length,
    }).toEqual({ outcomes: ['group full', 'ok'], count: 2, oneActive: 1 });
  });

  test('approve at the cap is group full (still pending, count unchanged); removing a pending member is not found', async () => {
    const host = await person();
    const ask = await group(host, { joinRule: 'ask', max: 2 });
    const [a, b] = [await person(), await person()];
    const w = postgresGroupsMembershipWriter(database);
    await w.join(a, ask);
    await w.decide(host, ask, a, true);
    await w.join(b, ask);
    const atCap = await count(ask);
    expect({
      approve: result(await w.decide(host, ask, b, true)),
      afterApprove: await statusOf(ask, b),
      remove: result(await w.remove(host, ask, b)),
      afterRemove: await statusOf(ask, b),
      atCap,
      count: await count(ask),
    }).toEqual({
      approve: 'group full',
      afterApprove: 'pending_approval',
      remove: 'not found',
      afterRemove: 'pending_approval',
      atCap: 2,
      count: 2,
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
