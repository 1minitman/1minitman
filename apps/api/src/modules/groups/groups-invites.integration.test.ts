import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest, withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { epochMicros, postgresGroupsInvitesStore } from './index';

// MOD-12-API-05 (P-0550; rules 15, 16, 19; GAP-MOD12-18, -31 to -34; TRX-335) on PostgreSQL
// through the member login: 0149's definers. Invites only to people matched or chatted with, at
// most `groups.invite_batch_max`, each skipped with its reason; one pending invite per person;
// accept past the join rules but not past a ban, the Black Badge or the cap; decline; expiry on
// read; the invitee's list, the candidates, and the member list.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!memberUrl || !ownerUrl)('group invites through the member login', () => {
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
      await owner`DELETE FROM group_invites WHERE inviter_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM conversations WHERE user_a = ANY(${users}::uuid[])`;
      await owner`DELETE FROM matches WHERE user_a = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const person = async (nickname?: string, role: 'BASIC' | 'ACTIVE' = 'ACTIVE') => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gin.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
    users.push(row!.id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${nickname ?? letters(`Inv${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    if (role !== 'BASIC') {
      await setMemberRoleForTest(row!.id, { role, grant: { source: 'badge' } }, ownerUrl);
    }
    return row!.id;
  };
  const group = async (
    ownerId: string,
    options: { joinRule?: string; status?: string; max?: number } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, max_members, guidelines_accepted_at)
      VALUES (${ownerId}, ${letters(`Invites ${run} ${n}`)}, ${options.status ?? 'active'},
              ${options.joinRule ?? 'public'}, ${options.max ?? 500}, now())
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now())`;
    return row!.id;
  };
  const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]) as [string, string];
  const matched = async (a: string, b: string, ended?: 'unmatch' | 'block') => {
    const [x, y] = pair(a, b);
    await owner`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at, status, ended_at, ended_reason)
      VALUES (${x}, ${y}, 'match', now() + interval '1 day',
              ${ended === undefined ? 'active' : ended === 'unmatch' ? 'unmatched' : 'blocked'},
              ${ended === undefined ? null : new Date()}, ${ended ?? null})`;
  };
  const chatted = async (a: string, b: string, state: 'open' | 'request' = 'open') => {
    const [x, y] = pair(a, b);
    await owner`
      INSERT INTO conversations (kind, user_a, user_b, state) VALUES ('direct_spec', ${x}, ${y}, ${state})`;
  };
  const join = async (groupId: string, userId: string, status = 'active', role = 'member') => {
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${groupId}, ${userId}, ${role}, ${status}, now())`;
    if (status === 'active') {
      await owner`UPDATE groups SET member_count = member_count + 1 WHERE id = ${groupId}`;
    }
  };
  const count = async (groupId: string) =>
    (await owner<{ n: number }[]>`SELECT member_count AS n FROM groups WHERE id = ${groupId}`)[0]!
      .n;
  const result = <T>(outcome: { ok: true; value: T } | { ok: false; refusal: string }) =>
    outcome.ok ? 'ok' : outcome.refusal;
  const skips = (
    rows: { userId: string; reason: string | null }[],
    names: Record<string, string>,
  ) => Object.fromEntries(rows.map((r) => [names[r.userId] ?? r.userId, r.reason ?? 'invited']));
  // A match ended with a status and reason of its own (the CHECK wants ended_at once not active).
  const endedMatch = async (a: string, b: string, status: string, reason: string | null) => {
    const [x, y] = pair(a, b);
    await owner`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at, status, ended_at, ended_reason)
      VALUES (${x}, ${y}, 'match', now() + interval '1 day', ${status}, now(), ${reason})`;
  };
  const closedChat = async (a: string, b: string, reason: string) => {
    const [x, y] = pair(a, b);
    await owner`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
      VALUES ('direct_spec', ${x}, ${y}, 'closed', now(), ${reason})`;
  };
  // The SQLSTATE of a definer error the store does not map to a refusal (it is thrown on).
  const sqlState = (pending: Promise<unknown>) =>
    pending.then(
      () => 'ok',
      (error: unknown) => {
        let current: unknown = error;
        while (current && typeof current === 'object') {
          const code = (current as { code?: unknown }).code;
          if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
          current = (current as { cause?: unknown }).cause;
        }
        return 'unknown';
      },
    );

  test('rule 15: matched and chatted are invited (N31); strangers, unmatched, requests, blocks, members and repeats are skipped with reasons', async () => {
    const host = await person();
    const pub = await group(host);
    const [mate, chat, stranger, unmatched, request, blocked, gone, member, asked] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    await matched(host, mate);
    await chatted(host, chat);
    await matched(host, unmatched, 'unmatch');
    await chatted(host, request, 'request');
    await matched(host, blocked);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocked}, ${host}, 'group')`;
    await matched(host, gone);
    await owner`UPDATE users SET status = 'suspended' WHERE id = ${gone}`;
    await matched(host, member);
    await join(pub, member);
    await matched(host, asked);
    await join(pub, asked, 'pending_approval');
    const s = postgresGroupsInvitesStore(database);
    const ids = [
      mate,
      chat,
      stranger,
      unmatched,
      request,
      blocked,
      gone,
      member,
      asked,
      host,
      mate,
    ];
    const sent = await s.send(host, pub, ids);
    const names = {
      [mate]: 'mate',
      [chat]: 'chat',
      [stranger]: 'stranger',
      [unmatched]: 'unmatched',
      [request]: 'request',
      [blocked]: 'blocked',
      [gone]: 'gone',
      [member]: 'member',
      [asked]: 'asked',
      [host]: 'self',
    };
    const again = await s.send(host, pub, [mate]);
    const n31 = await owner<{ c: string; params: string[] }[]>`
      SELECT template_code || '/' || channel::text AS c,
             (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(params) AS k) AS params
        FROM notifications
       WHERE user_id = ${mate} ORDER BY channel::text`;
    expect({
      rows: sent.ok ? sent.value.length : 0,
      reasons: sent.ok ? skips(sent.value, names) : sent.refusal,
      invite: sent.ok ? sent.value[0]!.invite?.status : null,
      again: again.ok ? again.value[0]!.reason : again.refusal,
      n31: n31.map((r) => r.c),
      // The copy's argument (TRX-176): a row without `group` fails delivery (render_failed).
      n31Params: [...new Set(n31.map((r) => r.params.join(',')))],
    }).toEqual({
      rows: 11,
      reasons: {
        // The second `mate` is the eleventh row, already invited by the first.
        mate: 'already_invited',
        chat: 'invited',
        stranger: 'unavailable',
        unmatched: 'unavailable',
        request: 'unavailable',
        blocked: 'unavailable',
        gone: 'unavailable',
        member: 'already_member',
        asked: 'already_member',
        self: 'unavailable',
      },
      invite: 'pending',
      again: 'already_invited',
      n31: ['N31/in_app', 'N31/push'],
      n31Params: ['group,group_id'],
    });
  });

  test('P-1020: a real member the inviter has no tie with answers exactly as an unknown id, unavailable; a match is invited (the control)', async () => {
    const host = await person();
    const pub = await group(host);
    const [stranger, mate] = [await person(), await person()];
    await matched(host, mate);
    const unknown = crypto.randomUUID();
    const sent = await postgresGroupsInvitesStore(database).send(host, pub, [
      stranger,
      unknown,
      mate,
    ]);
    const by = new Map(
      sent.ok ? sent.value.map((row) => [row.userId, row.reason ?? 'invited']) : [],
    );
    expect([by.get(stranger), by.get(unknown), by.get(mate)]).toEqual([
      'unavailable',
      'unavailable',
      'invited',
    ]);
  });

  test('rule 15: matches unmatched, blocked or ended by moderation and conversations closed by a block or moderation are no tie, in invites and candidates; banned and deleted are unavailable (no invite, no N31); expires_at follows groups.invite_expiry_days', async () => {
    const host = await person();
    const pub = await group(host);
    const [live, unmatched, blockedMatch, moderated, closedBlocked, closedModerated, banned, gone] =
      [
        await person('Livia'),
        await person('Unmatcha'),
        await person('Blocka'),
        await person('Moddy'),
        await person('Clobby'),
        await person('Clomod'),
        await person('Banny'),
        await person('Gonzo'),
      ];
    await matched(host, live);
    // Each ended without the reason the status implies, so the status itself is what refuses.
    await endedMatch(host, unmatched, 'unmatched', null);
    await endedMatch(host, blockedMatch, 'blocked', null);
    await endedMatch(host, moderated, 'closed', 'moderation');
    await closedChat(host, closedBlocked, 'blocked');
    await closedChat(host, closedModerated, 'moderation');
    await matched(host, banned);
    await join(pub, banned, 'banned');
    await matched(host, gone);
    await owner`UPDATE users SET deleted_at = now() WHERE id = ${gone}`;
    const s = postgresGroupsInvitesStore(database);
    const sent = await withRemoteConfigForTest(
      { 'groups.invite_expiry_days': 3 },
      () =>
        s.send(host, pub, [
          live,
          unmatched,
          blockedMatch,
          moderated,
          closedBlocked,
          closedModerated,
          banned,
          gone,
        ]),
      ownerUrl,
    );
    const names = {
      [live]: 'live',
      [unmatched]: 'unmatched',
      [blockedMatch]: 'blockedMatch',
      [moderated]: 'moderated',
      [closedBlocked]: 'closedBlocked',
      [closedModerated]: 'closedModerated',
      [banned]: 'banned',
      [gone]: 'gone',
    };
    const days = await owner<{ d: number }[]>`
      SELECT extract(day FROM expires_at - created_at)::int AS d FROM group_invites
       WHERE group_id = ${pub} AND invitee_id = ${live}`;
    const bannedInvites = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM group_invites WHERE group_id = ${pub} AND invitee_id = ${banned}`;
    const bannedN31 = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications WHERE user_id = ${banned} AND template_code = 'N31'`;
    const candidates = await s.candidates(host, undefined, undefined, 21);
    expect({
      reasons: sent.ok ? skips(sent.value, names) : sent.refusal,
      days: days.map((r) => r.d),
      banned: [bannedInvites[0]!.n, bannedN31[0]!.n],
      // The banned member is still a candidate: the list knows no group.
      candidates: candidates.map((c) => c.nickname),
    }).toEqual({
      reasons: {
        live: 'invited',
        unmatched: 'unavailable',
        blockedMatch: 'unavailable',
        moderated: 'unavailable',
        closedBlocked: 'unavailable',
        closedModerated: 'unavailable',
        banned: 'unavailable',
        gone: 'unavailable',
      },
      days: [3],
      banned: [0, 0],
      candidates: ['Banny', 'Livia'],
    });
  });

  test('the batch: groups.invite_batch_max read in the database; past it, over_batch', async () => {
    const host = await person();
    const pub = await group(host);
    const [a, b, c] = [await person(), await person(), await person()];
    for (const who of [a, b, c]) await matched(host, who);
    const s = postgresGroupsInvitesStore(database);
    const sent = await withRemoteConfigForTest(
      { 'groups.invite_batch_max': 2 },
      () => s.send(host, pub, [a, b, c]),
      ownerUrl,
    );
    expect(sent.ok ? sent.value.map((r) => r.reason ?? 'invited') : sent.refusal).toEqual([
      'invited',
      'invited',
      'over_batch',
    ]);
  });

  test('GAP-MOD12-35: a decline holds off that inviter for groups.invite_decline_cooldown_days; another inviter is unaffected', async () => {
    const host = await person();
    const pub = await group(host);
    const [other, x] = [await person(), await person()];
    await join(pub, other);
    await matched(host, x);
    await matched(other, x);
    const s = postgresGroupsInvitesStore(database);
    const reasons = (sent: Awaited<ReturnType<typeof s.send>>) =>
      sent.ok ? sent.value.map((r) => r.reason ?? 'invited') : sent.refusal;
    const idOf = (sent: Awaited<ReturnType<typeof s.send>>) =>
      sent.ok ? sent.value[0]!.invite!.id : '';
    const first = await s.send(host, pub, [x]);
    await s.decline(x, idOf(first));
    const again = await s.send(host, pub, [x]);
    const byOther = await s.send(other, pub, [x]);
    await s.decline(x, idOf(byOther));
    // Past the cooldown (default 30 days, set to 7 here) the first inviter may invite again.
    await owner`
      UPDATE group_invites SET responded_at = now() - interval '8 days'
       WHERE group_id = ${pub} AND inviter_id = ${host}`;
    const after = await withRemoteConfigForTest(
      { 'groups.invite_decline_cooldown_days': 7 },
      () => s.send(host, pub, [x]),
      ownerUrl,
    );
    const otherAgain = await s.send(other, pub, [x]);
    expect({
      first: reasons(first),
      again: reasons(again),
      byOther: reasons(byOther),
      after: reasons(after),
      otherAgain: reasons(otherAgain),
    }).toEqual({
      first: ['invited'],
      again: ['declined_recently'],
      byOther: ['invited'],
      after: ['invited'],
      // Still within the default cooldown of their own decline.
      otherAgain: ['declined_recently'],
    });
  });

  test('who may invite: active members; in an invite-only group the managers only; never into review, paused or hidden groups (GAP-MOD12-32, -34)', async () => {
    const host = await person();
    const [pub, invite, review, paused] = [
      await group(host),
      await group(host, { joinRule: 'invite' }),
      await group(host, { status: 'pending_review' }),
      await group(host, { status: 'paused' }),
    ];
    const [plain, admin, outsider, target] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    for (const g of [pub, invite]) await join(g, plain);
    await join(invite, admin, 'active', 'admin');
    for (const who of [plain, admin, outsider, host]) await matched(who, target);
    const s = postgresGroupsInvitesStore(database);
    expect({
      plainPublic: result(await s.send(plain, pub, [target])),
      plainInviteOnly: result(await s.send(plain, invite, [target])),
      adminInviteOnly: result(await s.send(admin, invite, [crypto.randomUUID()])),
      outsiderPublic: result(await s.send(outsider, pub, [target])),
      outsiderInviteOnly: result(await s.send(outsider, invite, [target])),
      review: result(await s.send(host, review, [target])),
      paused: result(await s.send(host, paused, [target])),
    }).toEqual({
      plainPublic: 'ok',
      plainInviteOnly: 'group role required',
      adminInviteOnly: 'ok',
      outsiderPublic: 'group role required',
      outsiderInviteOnly: 'not found',
      review: 'not found',
      paused: 'group paused',
    });
  });

  test('rule 16: accept joins past the ask and invite rules (count + 1); only the invitee; once; decline; expiry', async () => {
    const host = await person();
    const [ask, invite] = [
      await group(host, { joinRule: 'ask' }),
      await group(host, { joinRule: 'invite' }),
    ];
    const [me, other, late] = [await person(), await person(), await person()];
    for (const who of [me, other, late]) await matched(host, who);
    const s = postgresGroupsInvitesStore(database);
    const id = async (g: string, who: string) => {
      const sent = await s.send(host, g, [who]);
      return sent.ok ? sent.value[0]!.invite!.id : '';
    };
    const [toAsk, toInvite, toDecline, toExpire] = [
      await id(ask, me),
      await id(invite, me),
      await id(ask, other),
      await id(invite, late),
    ];
    const byOther = await s.accept(other, toAsk);
    const accepted = await s.accept(me, toAsk);
    const twice = await s.accept(me, toAsk);
    const acceptedInvite = await s.accept(me, toInvite);
    const declined = await s.decline(other, toDecline);
    const acceptDeclined = await s.accept(other, toDecline);
    await owner`UPDATE group_invites SET expires_at = now() - interval '1 minute' WHERE id = ${toExpire}`;
    const expired = await s.accept(late, toExpire);
    const listed = await s.mine(late, undefined, 21);
    const resent = await s.send(host, invite, [late]);
    expect({
      byOther: result(byOther),
      accepted: accepted.ok && [accepted.value.invite.status, accepted.value.membership.status],
      twice: result(twice),
      acceptedInvite: acceptedInvite.ok && acceptedInvite.value.membership.status,
      counts: [await count(ask), await count(invite)],
      declined: declined.ok && declined.value.status,
      acceptDeclined: result(acceptDeclined),
      expired: result(expired),
      listedExpired: listed.length,
      // A pending invite past expires_at is expired on the next send, and a new one is written.
      resent: resent.ok && resent.value[0]!.reason,
      states: (
        await owner<{ s: string }[]>`
          SELECT status::text AS s FROM group_invites WHERE group_id = ${invite} AND invitee_id = ${late}
           ORDER BY created_at`
      ).map((r) => r.s),
    }).toEqual({
      byOther: 'not found',
      accepted: ['accepted', 'active'],
      twice: 'not pending',
      acceptedInvite: 'active',
      counts: [2, 2],
      declined: 'declined',
      acceptDeclined: 'not pending',
      expired: 'not pending',
      listedExpired: 0,
      resent: null,
      states: ['expired', 'pending'],
    });
  });

  test('accept refusals: Black Badge (GAP-MOD12-31), banned, paused, full, blocked owner; a removed member comes back on a manager invite only (GAP-MOD12-33)', async () => {
    const host = await person();
    const [pub, tiny] = [await group(host), await group(host, { max: 2 })];
    const [basic, banned, pausedOne, full, blockedOne, removed, plain, filler] = [
      await person(undefined, 'BASIC'),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    for (const who of [basic, banned, pausedOne, full, blockedOne, removed])
      await matched(host, who);
    await join(pub, plain);
    await matched(plain, removed);
    const s = postgresGroupsInvitesStore(database);
    const id = async (g: string, who: string, by = host) => {
      const sent = await s.send(by, g, [who]);
      return sent.ok ? (sent.value[0]!.invite?.id ?? sent.value[0]!.reason!) : sent.refusal;
    };
    const toBasic = await id(pub, basic);
    const toBanned = await id(pub, banned);
    await join(pub, banned, 'banned');
    const toPaused = await id(pub, pausedOne);
    const toFull = await id(tiny, full);
    await join(tiny, filler);
    const toBlocked = await id(pub, blockedOne);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blockedOne}, ${host}, 'group')`;
    await join(pub, removed, 'removed');
    const plainToRemoved = await id(pub, removed, plain);
    const hostToRemoved = await id(pub, removed);
    expect({
      basic: result(await s.accept(basic, toBasic)),
      banned: result(await s.accept(banned, toBanned)),
      full: result(await s.accept(full, toFull)),
      blocked: result(await s.accept(blockedOne, toBlocked)),
      plainToRemoved,
      removedBack: result(await s.accept(removed, hostToRemoved)),
      paused: await (async () => {
        await owner`UPDATE groups SET status = 'paused' WHERE id = ${pub}`;
        const r = result(await s.accept(pausedOne, toPaused));
        await owner`UPDATE groups SET status = 'active' WHERE id = ${pub}`;
        return r;
      })(),
    }).toEqual({
      basic: 'badge required',
      banned: 'banned',
      full: 'group full',
      blocked: 'not found',
      plainToRemoved: 'unavailable',
      removedBack: 'ok',
      paused: 'group paused',
    });
  });

  test('the lists: my invites newest first; candidates A–Z with a search and no blocks; members by role, pending for managers only, no blocked pair', async () => {
    const host = await person('Hosta');
    const [g1, g2] = [await group(host), await group(host, { joinRule: 'ask' })];
    const me = await person('Meera');
    const [ann, bob, cyd, blockedOne] = [
      await person('Annie'),
      await person('Bobby'),
      await person('Cydney'),
      await person('Zelda'),
    ];
    await matched(host, me);
    await matched(me, bob);
    await chatted(me, ann);
    await matched(me, cyd);
    await matched(me, blockedOne);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}, ${blockedOne}, 'group')`;
    const s = postgresGroupsInvitesStore(database);
    await s.send(host, g1, [me]);
    await s.send(host, g2, [me]);
    const invites = await s.mine(me, undefined, 21);
    // The next page after the newest, by its timestamp key in microseconds (P-0561 finding).
    const invitesAfter = await s.mine(
      me,
      { key: epochMicros(invites[0]!.createdAt), id: invites[0]!.id },
      21,
    );
    const all = await s.candidates(me, undefined, undefined, 21);
    const page1 = await s.candidates(me, undefined, undefined, 2);
    const page2 = await s.candidates(
      me,
      undefined,
      { key: page1[1]!.sortKey, id: page1[1]!.userId },
      2,
    );
    const searched = await s.candidates(me, 'BB', undefined, 21);
    const wild = await s.candidates(me, '%', undefined, 21);
    // Members: g1 has the host (owner), an admin, ann, and blockedOne; g2 has a pending request.
    await join(g1, ann);
    await join(g1, cyd, 'active', 'admin');
    await join(g1, blockedOne);
    await join(g1, me);
    await join(g2, bob, 'pending_approval');
    await join(g2, me);
    const members = await s.members(me, g1, 'active', undefined, 21);
    const pendingByMember = await s.members(me, g2, 'pending_approval', undefined, 21);
    const pendingByOwner = await s.members(host, g2, 'pending_approval', undefined, 21);
    const outsider = await person();
    const byOutsider = await s.members(outsider, g1, 'active', undefined, 21);
    const m1 = await s.members(host, g1, 'active', undefined, 2);
    const m2 =
      m1.ok &&
      (await s.members(
        host,
        g1,
        'active',
        { key: m1.value[1]!.sortKey, id: m1.value[1]!.userId },
        21,
      ));
    expect({
      invites: invites.map((i) => i.groupId),
      invitesAfter: invitesAfter.map((i) => i.groupId),
      all: all.map((c) => c.nickname),
      pages: [...page1, ...page2].map((c) => c.nickname),
      searched: searched.map((c) => c.nickname),
      wild: wild.length,
      members: members.ok && members.value.map((m) => `${m.nickname}:${m.role}`),
      pendingByMember: result(pendingByMember),
      pendingByOwner: pendingByOwner.ok && pendingByOwner.value.map((m) => m.nickname),
      byOutsider: result(byOutsider),
      paged: m2 && m2.ok && [...(m1.ok ? m1.value : []), ...m2.value].map((m) => m.role),
    }).toEqual({
      invites: [g2, g1],
      invitesAfter: [g1],
      all: ['Annie', 'Bobby', 'Cydney', 'Hosta'],
      pages: ['Annie', 'Bobby', 'Cydney', 'Hosta'],
      searched: ['Bobby'],
      wild: 0,
      members: ['Hosta:owner', 'Cydney:admin', 'Annie:member', 'Meera:member'],
      pendingByMember: 'group role required',
      pendingByOwner: ['Bobby'],
      byOutsider: 'group role required',
      // The host sees everyone in g1, blockedOne included (no block with the host).
      paged: ['owner', 'admin', 'member', 'member', 'member'],
    });
  });

  // P-1069 (TRX-845; P-1068 survey): accept_group_invite() takes the group row lock before the
  // cap (0149:195, 221), the same lock as a join. Two invitees accepting at once for the last seat.
  test('the seat cap under a race: two invitees accept at once with one seat left; one joins, the other is group full, the count never passes the cap (P-1069)', async () => {
    const host = await person();
    const last = await group(host, { max: 3 });
    const [filler, a, b] = [await person(), await person(), await person()];
    await join(last, filler);
    for (const who of [a, b]) await matched(host, who);
    const s = postgresGroupsInvitesStore(database);
    const sent = await s.send(host, last, [a, b]);
    if (!sent.ok) throw new Error(`invites refused: ${sent.refusal}`);
    const [toA, toB] = [a, b].map((who) => sent.value.find((r) => r.userId === who)!.invite!.id);
    const outcomes = await Promise.all([s.accept(a, toA!), s.accept(b, toB!)]);
    expect({
      outcomes: outcomes.map(result).sort(),
      count: await count(last),
      active: (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM group_members WHERE group_id = ${last} AND status = 'active'`
      )[0]!.n,
    }).toEqual({ outcomes: ['group full', 'ok'], count: 3, active: 3 });
  });

  test("accept and decline edges: a plain member's invite never brings back a member a manager removed since (GAP-MOD12-33); accepting while active keeps the count; someone else's invite is not found; an expired one is not pending", async () => {
    const host = await person();
    const pub = await group(host);
    const [plain, back, already, invitee, stranger] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    await join(pub, plain);
    await matched(plain, back);
    for (const who of [already, invitee, stranger]) await matched(host, who);
    const s = postgresGroupsInvitesStore(database);
    const id = async (by: string, who: string) => {
      const sent = await s.send(by, pub, [who]);
      return sent.ok ? (sent.value[0]!.invite?.id ?? sent.value[0]!.reason!) : sent.refusal;
    };
    const statusOf = async (userId: string) =>
      (
        await owner<{ s: string }[]>`
          SELECT status::text AS s FROM group_members WHERE group_id = ${pub} AND user_id = ${userId}`
      )[0]?.s ?? null;
    const inviteStatus = async (inviteId: string) =>
      (
        await owner<
          { s: string }[]
        >`SELECT status::text AS s FROM group_invites WHERE id = ${inviteId}`
      )[0]?.s ?? null;
    // A plain member invites; the invitee joins on their own, then the owner removes them.
    const toBack = await id(plain, back);
    await join(pub, back);
    await owner`
      UPDATE group_members SET status = 'removed', removed_by = ${host}, left_at = now()
       WHERE group_id = ${pub} AND user_id = ${back}`;
    await owner`UPDATE groups SET member_count = member_count - 1 WHERE id = ${pub}`;
    const backAccept = result(await s.accept(back, toBack));
    // Invited, then joined on their own before accepting.
    const toAlready = await id(host, already);
    await join(pub, already);
    const before = await count(pub);
    const alreadyAccept = result(await s.accept(already, toAlready));
    const after = await count(pub);
    // Someone else's invite, then an expired one.
    const toInvitee = await id(host, invitee);
    const byStranger = result(await s.decline(stranger, toInvitee));
    const stillPending = await inviteStatus(toInvitee);
    await owner`UPDATE group_invites SET expires_at = now() - interval '1 minute' WHERE id = ${toInvitee}`;
    const expired = result(await s.decline(invitee, toInvitee));
    expect({
      backAccept,
      back: await statusOf(back),
      backInvite: await inviteStatus(toBack),
      alreadyAccept,
      counts: [before, after],
      alreadyInvite: await inviteStatus(toAlready),
      byStranger,
      stillPending,
      expired,
    }).toEqual({
      backAccept: 'not pending',
      back: 'removed',
      backInvite: 'pending',
      alreadyAccept: 'ok',
      // owner, plain and already
      counts: [3, 3],
      alreadyInvite: 'accepted',
      byStranger: 'not found',
      stillPending: 'pending',
      expired: 'not pending',
    });
  });

  test('the lists: my invites hide a blocked inviter and a group since removed or in review; the member list takes active or pending only (22023); an outsider of an invite-only group is not told it exists', async () => {
    const host = await person();
    const [fromPlain, removedLater, reviewLater, shown, inviteOnly] = [
      await group(host),
      await group(host),
      await group(host),
      await group(host),
      await group(host, { joinRule: 'invite' }),
    ];
    const [plain, me, outsider] = [await person(), await person(), await person()];
    await join(fromPlain, plain);
    await matched(plain, me);
    await matched(host, me);
    const s = postgresGroupsInvitesStore(database);
    await s.send(plain, fromPlain, [me]);
    await s.send(host, removedLater, [me]);
    await s.send(host, reviewLater, [me]);
    await s.send(host, shown, [me]);
    const listedBefore = (await s.mine(me, undefined, 21)).length;
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${me}, ${plain}, 'group')`;
    await owner`UPDATE groups SET status = 'removed' WHERE id = ${removedLater}`;
    await owner`UPDATE groups SET status = 'pending_review' WHERE id = ${reviewLater}`;
    const listed = await s.mine(me, undefined, 21);
    const otherStatus = (status: string) =>
      sqlState(s.members(host, shown, status as 'active', undefined, 21));
    expect({
      listedBefore,
      listed: listed.map((i) => i.groupId),
      banned: await otherStatus('banned'),
      left: await otherStatus('left'),
      outsider: result(await s.members(outsider, inviteOnly, 'active', undefined, 21)),
    }).toEqual({
      listedBefore: 4,
      listed: [shown],
      banned: '22023',
      left: '22023',
      outsider: 'not found',
    });
  });
});
