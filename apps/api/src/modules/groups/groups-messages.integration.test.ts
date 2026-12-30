import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest, withRemoteConfigForTest } from '@1minitman/db/test-support';
import { GroupMessageReactionDataSchema } from '@1minitman/contracts';
import { createEntitlementResolver } from '@1minitman/entitlements';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { postgresEntitlementSource } from '../member-identity/infrastructure/account-repository';
import { createGroupsMessages, groupMessagesCodec, postgresGroupsMessagesStore } from './index';

// MOD-12-API-06 (P-0561; rules 10–14, 19, 20; GAP-MOD12-02, -17, -36, -40; TRX-345) on PostgreSQL
// through the member login: 0158's definers. A post takes the client id first (a retry answers the
// original), checks the room, the pause, the post rule, a group_posts restriction and the live
// groups.message_max_chars, and counts one unread for each other member who can see it. Blocked
// pairs are hidden both ways. Delete is the chat's (0087): final, the body kept, one fewer unread
// for those who had not read it. Mark read recounts. Reactions only from groups.reaction_set.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!memberUrl || !ownerUrl)('group messages through the member login', () => {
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
      const groups = owner`SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_message_reactions WHERE group_id IN (${groups})`;
      await owner`DELETE FROM group_message_client_ids WHERE sender_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_messages WHERE group_id IN (${groups})`;
      await owner`DELETE FROM group_members WHERE group_id IN (${groups})`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM account_restrictions WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const person = async (nickname?: string) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gmsg.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
    users.push(row!.id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${nickname ?? letters(`Msg${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    await setMemberRoleForTest(row!.id, { role: 'ACTIVE', grant: { source: 'badge' } }, ownerUrl);
    return row!.id;
  };
  const group = async (
    ownerId: string,
    options: { joinRule?: string; postRule?: string; status?: string } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, post_rule, guidelines_accepted_at)
      VALUES (${ownerId}, ${letters(`Messages ${run} ${n}`)}, ${options.status ?? 'active'},
              ${options.joinRule ?? 'public'}, ${options.postRule ?? 'premium_plus'}, now())
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now() - interval '1 hour')`;
    return row!.id;
  };
  const join = async (groupId: string, userId: string, role = 'member') => {
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${groupId}, ${userId}, ${role}, 'active', now() - interval '1 hour')`;
    await owner`UPDATE groups SET member_count = member_count + 1 WHERE id = ${groupId}`;
  };
  const block = (blocker: string, blocked: string) =>
    owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blocker}, ${blocked}, 'group')`;
  const unread = async (groupId: string, ...ids: string[]) =>
    (
      await owner<{ user_id: string; n: number }[]>`
        SELECT user_id::text AS user_id, unread_count AS n FROM group_members
         WHERE group_id = ${groupId} AND user_id = ANY(${ids}::uuid[])`
    ).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.user_id]: r.n }), {});
  const result = <T>(outcome: { ok: true; value: T } | { ok: false; refusal: string }) =>
    outcome.ok ? 'ok' : outcome.refusal;
  const s = () => postgresGroupsMessagesStore(database);
  const post = (sender: string, groupId: string, body = 'hello', extra: object = {}) =>
    s().send(sender, groupId, {
      clientMsgId: crypto.randomUUID(),
      body,
      replyToId: null,
      safetyFlags: [],
      ...extra,
    });
  const idOf = (sent: Awaited<ReturnType<typeof post>>) => (sent.ok ? sent.value.messageId : '');
  // The SQLSTATE of an error the store throws on.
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
        return 'error';
      },
    );

  test('rules 13 and 14: a post counts one unread for each other member; a retry answers the original; a client id from another group is refused', async () => {
    const host = await person();
    const [a, b] = [await person(), await person()];
    const g = await group(host);
    const other = await group(host);
    await join(g, a);
    await join(g, b);
    await join(other, a);
    const clientMsgId = crypto.randomUUID();
    const input = { clientMsgId, body: 'first', replyToId: null, safetyFlags: ['money'] };
    const first = await s().send(a, g, input);
    const again = await s().send(a, g, input);
    const elsewhere = await s().send(a, other, input);
    const id = idOf(first);
    const reply = await post(b, g, 'a reply', { replyToId: id });
    const seen = await s().message(b, g, id);
    const [flags] = await owner<{ f: string[] }[]>`
      SELECT safety_flags AS f FROM group_messages WHERE id = ${id}`;
    expect({
      first: first.ok && first.value.replayed,
      again: again.ok && [again.value.messageId === id, again.value.replayed],
      elsewhere: result(elsewhere),
      reply: result(reply),
      unread: await unread(g, host, a, b),
      seen: seen && [seen.body, seen.senderId === a, seen.kind, seen.reactions],
      flags: flags!.f,
    }).toEqual({
      first: false,
      again: [true, true],
      elsewhere: 'client id reused',
      reply: 'ok',
      unread: { [host]: 2, [a]: 1, [b]: 1 },
      seen: ['first', true, 'text', []],
      flags: ['money'],
    });
  });

  test('rules 10–12: a post refused: outside the group, invite-only, paused, admins only (rule 10), restricted (rule 11), too long or blank (rule 12), a reply elsewhere, a blocked owner', async () => {
    const host = await person();
    const [member, outsider, restricted, admin, blockedOwner] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    const inviteOnly = await group(host, { joinRule: 'invite' });
    const paused = await group(host, { status: 'paused' });
    const adminsOnly = await group(host, { postRule: 'admins' });
    for (const groupId of [g, paused, adminsOnly]) await join(groupId, member);
    await join(g, restricted);
    await join(adminsOnly, admin, 'admin');
    await join(g, blockedOwner);
    await block(host, blockedOwner);
    await owner`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at)
      VALUES (${restricted}, 'restricted', ARRAY['group_posts'], 'moderator', 'spam',
              now() - interval '1 minute')`;
    const elsewhere = idOf(await post(host, inviteOnly));
    const short = await withRemoteConfigForTest(
      { 'groups.message_max_chars': 5 },
      async () => [result(await post(member, g, 'sixsix')), result(await post(member, g, 'five5'))],
      ownerUrl,
    );
    expect({
      outsider: result(await post(outsider, g)),
      inviteOnly: result(await post(outsider, inviteOnly)),
      paused: result(await post(member, paused)),
      adminsOnlyMember: result(await post(member, adminsOnly)),
      adminsOnlyAdmin: result(await post(admin, adminsOnly)),
      restricted: result(await post(restricted, g)),
      short,
      blank: result(await post(member, g, '   ')),
      replyElsewhere: result(await post(member, g, 'hi', { replyToId: elsewhere })),
      blockedOwner: result(await post(blockedOwner, g)),
    }).toEqual({
      outsider: 'group role required',
      inviteOnly: 'not found',
      paused: 'group paused',
      adminsOnlyMember: 'group role required',
      adminsOnlyAdmin: 'ok',
      restricted: 'restricted',
      short: ['body length', 'ok'],
      blank: 'body length',
      replyElsewhere: 'not found',
      blockedOwner: 'not found',
    });
  });

  test('rule 19: a blocked pair is hidden both ways: no message, no unread, no frame, no reaction', async () => {
    const host = await person();
    const [a, x, c] = [await person(), await person(), await person()];
    const g = await group(host);
    for (const m of [a, x, c]) await join(g, m);
    await block(x, a);
    await withRemoteConfigForTest(
      { 'groups.reaction_set': ['👍', '❤️'] },
      async () => {
        const fromA = idOf(await post(a, g, 'from a'));
        const fromX = idOf(await post(x, g, 'from x'));
        await s().react(x, g, fromX, '👍');
        await s().react(c, g, fromX, '👍');
        const listedByX = await s().list(x, g, undefined, 21);
        const listedByA = await s().list(a, g, undefined, 21);
        const mineByA = await s().message(a, g, fromX);
        const reactToHidden = await s().react(x, g, fromA, '👍');
        expect({
          byX: listedByX.ok && listedByX.value.map((m) => m.body),
          byA: listedByA.ok && listedByA.value.map((m) => m.body),
          reactionsSeenByA: mineByA?.reactions,
          audienceOfA: (await s().audience(a, g, fromA)).includes(x),
          unread: await unread(g, a, x, c),
          reactToHidden: result(reactToHidden),
        }).toEqual({
          byX: ['from x'],
          byA: ['from a'],
          // a cannot see x's message at all.
          reactionsSeenByA: undefined,
          audienceOfA: false,
          // x's post counts for host and c only; a's for host and c only.
          unread: { [a]: 0, [x]: 0, [c]: 2 },
          reactToHidden: 'not found',
        });
      },
      ownerUrl,
    );
  });

  test('P-1018 (0295): an outsider of a paused or pending-review group finds no room, as the read; of a visible group, no role; a former member keeps the role answer', async () => {
    const host = await person();
    const [outsider, former] = [await person(), await person()];
    const pub = await group(host);
    const paused = await group(host, { status: 'paused' });
    const review = await group(host, { status: 'pending_review' });
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${paused}, ${former}, 'member', 'left', now())`;
    const listed = async (who: string, groupId: string) =>
      result(await s().list(who, groupId, undefined, 21));
    expect({
      // The positive control: a group the read shows the outsider.
      visible: await listed(outsider, pub),
      paused: await listed(outsider, paused),
      review: await listed(outsider, review),
      postPaused: result(await post(outsider, paused)),
      formerPaused: await listed(former, paused),
      unknown: await listed(outsider, crypto.randomUUID()),
    }).toEqual({
      visible: 'group role required',
      paused: 'not found',
      review: 'not found',
      postPaused: 'not found',
      formerPaused: 'group role required',
      unknown: 'not found',
    });
  });

  test('P-1018 (0295): deleting a blocked sender’s message answers as a missing one; an unblocked sender’s is refused by role', async () => {
    const host = await person();
    const [a, x, y] = [await person(), await person(), await person()];
    const g = await group(host);
    for (const who of [a, x, y]) await join(g, who);
    const fromX = idOf(await post(x, g, 'from x'));
    const fromY = idOf(await post(y, g, 'from y'));
    await block(a, x);
    expect({
      blocked: result(await s().remove(a, g, fromX)),
      missing: result(await s().remove(a, g, crypto.randomUUID())),
      // The positive control: the same plain member and a sender not blocked.
      unblocked: result(await s().remove(a, g, fromY)),
    }).toEqual({ blocked: 'not found', missing: 'not found', unblocked: 'group role required' });
  });

  test('delete as chat (0087): the sender, the owner or an admin; final; the body kept; one fewer unread for those who had not read it', async () => {
    const host = await person();
    const [a, b, reader, admin, x] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    await join(g, a);
    await join(g, b);
    await join(g, reader);
    await join(g, admin, 'admin');
    await join(g, x);
    // x blocked a: a's posts never count for x, so their deletes never lower x's count.
    await block(x, a);
    await post(host, g, 'h0');
    const m1 = idOf(await post(a, g, 'one'));
    const m2 = idOf(await post(a, g, 'two'));
    await s().read(reader, g, m1);
    const byOther = await s().remove(b, g, m1);
    const bySender = await s().remove(a, g, m1);
    const again = await s().remove(a, g, m1);
    const byAdmin = await s().remove(admin, g, m2);
    const unknown = await s().remove(a, g, crypto.randomUUID());
    const [kept] = await owner<{ body: string; deleted_by: string }[]>`
      SELECT body, deleted_by::text AS deleted_by FROM group_messages WHERE id = ${m1}`;
    const listed = await s().list(host, g, undefined, 21);
    const editBody = await sqlState(
      owner`UPDATE group_messages SET body = 'changed' WHERE id = ${m1}`,
    );
    const undelete = await sqlState(
      owner`UPDATE group_messages SET deleted_at = NULL WHERE id = ${m1}`,
    );
    const erase = await sqlState(owner`UPDATE group_messages SET body = NULL WHERE id = ${m1}`);
    const editLive = idOf(await post(a, g, 'three'));
    const editUndeleted = await sqlState(
      owner`UPDATE group_messages SET body = 'changed' WHERE id = ${editLive}`,
    );
    expect({
      byOther: result(byOther),
      bySender: bySender.ok && bySender.value.deleted,
      again: again.ok && again.value.deleted,
      byAdmin: result(byAdmin),
      unknown: result(unknown),
      kept: [kept!.body, kept!.deleted_by === a],
      listed: listed.ok && listed.value.map((m) => [m.body, m.deletedAt !== null]),
      // reader had read m1; x keeps h0's unread through both deletes (a blocked pair).
      unread: await unread(g, host, b, reader, admin, x),
      trigger: [editBody, undelete, erase, editUndeleted],
    }).toEqual({
      byOther: 'group role required',
      bySender: true,
      again: false,
      byAdmin: 'ok',
      unknown: 'not found',
      kept: ['one', true],
      // Read before "three"; a deleted message is listed without its body (kept in the row).
      listed: [
        [null, true],
        [null, true],
        ['h0', false],
      ],
      unread: { [host]: 1, [b]: 2, [reader]: 1, [admin]: 2, [x]: 1 },
      trigger: ['55000', '55000', 'ok', '55000'],
    });
  });

  test('mark read moves forward only and recounts; a message of another group is refused; the list pages by (created_at, id)', async () => {
    const host = await person();
    const a = await person();
    const g = await group(host);
    const other = await group(host);
    await join(g, a);
    const ids: string[] = [];
    for (const body of ['m1', 'm2', 'm3', 'm4']) ids.push(idOf(await post(host, g, body)));
    const toSecond = await s().read(a, g, ids[1]!);
    const back = await s().read(a, g, ids[0]!);
    const foreign = idOf(await post(host, other, 'elsewhere'));
    const wrong = await s().read(a, g, foreign);
    const page1 = await s().list(a, g, undefined, 2);
    const last = page1.ok ? page1.value.at(-1)! : undefined;
    const page2 = await s().list(a, g, last && { key: last.sortKey, id: last.id }, 21);
    expect({
      toSecond: toSecond.ok && toSecond.value.unreadCount,
      back: back.ok && [
        back.value.unreadCount,
        back.value.lastReadAt === (toSecond.ok && toSecond.value.lastReadAt),
      ],
      wrong: result(wrong),
      pages: [page1, page2].map((p) => p.ok && p.value.map((m) => m.body)),
    }).toEqual({
      toSecond: 2,
      back: [2, true],
      wrong: 'message not in group',
      pages: [
        ['m4', 'm3'],
        ['m2', 'm1'],
      ],
    });
  });

  test('rule 20 and GAP-MOD12-36: reactions only from groups.reaction_set, refused while it is not set; one per member; removal always works', async () => {
    const host = await person();
    const [a, b] = [await person(), await person()];
    const g = await group(host);
    const paused = await group(host);
    await join(g, a);
    await join(g, b);
    await join(paused, a);
    const m = idOf(await post(host, g, 'react to me'));
    const p = idOf(await post(host, paused, 'paused soon'));
    await owner`UPDATE groups SET status = 'paused' WHERE id = ${paused}`;
    const unset = await s().react(a, g, m, '👍');
    const outcomes = await withRemoteConfigForTest(
      { 'groups.reaction_set': ['👍', '❤️'] },
      async () => {
        const first = await s().react(a, g, m, '👍');
        const changed = await s().react(a, g, m, '❤️');
        const byB = await s().react(b, g, m, '❤️');
        const notAllowed = await s().react(b, g, m, '🍕');
        const inPaused = await s().react(a, paused, p, '👍');
        const removed = await s().unreact(a, g, m);
        const removedAgain = await s().unreact(a, g, m);
        await s().remove(host, g, m);
        const onDeleted = await s().react(b, g, m, '👍');
        return { first, changed, byB, notAllowed, inPaused, removed, removedAgain, onDeleted };
      },
      ownerUrl,
    );
    const v = (o: { ok: true; value: unknown } | { ok: false; refusal: string }) =>
      o.ok ? o.value : o.refusal;
    expect({
      unset: result(unset),
      first: v(outcomes.first),
      changed: v(outcomes.changed),
      byB: v(outcomes.byB),
      notAllowed: v(outcomes.notAllowed),
      inPaused: v(outcomes.inPaused),
      removed: v(outcomes.removed),
      removedAgain: v(outcomes.removedAgain),
      onDeleted: v(outcomes.onDeleted),
    }).toEqual({
      unset: 'reactions unavailable',
      first: [{ emoji: '👍', count: 1, mine: true }],
      changed: [{ emoji: '❤️', count: 1, mine: true }],
      byB: [{ emoji: '❤️', count: 2, mine: true }],
      notAllowed: 'emoji not allowed',
      inPaused: 'group paused',
      removed: [{ emoji: '❤️', count: 1, mine: false }],
      removedAgain: [{ emoji: '❤️', count: 1, mine: false }],
      onDeleted: 'not found',
    });
  });

  test("rule 19 for frames: the audience follows the sender's blocks, not the actor's (a manager deleting)", async () => {
    const host = await person();
    const [sender, admin, blockedWithAdmin, blockedWithSender, plain] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    await join(g, sender);
    await join(g, admin, 'admin');
    for (const m of [blockedWithAdmin, blockedWithSender, plain]) await join(g, m);
    await block(admin, blockedWithAdmin);
    await block(blockedWithSender, sender);
    const m = idOf(await post(sender, g, 'to be removed'));
    const bySender = await s().audience(sender, g, m);
    await s().remove(admin, g, m);
    const byAdmin = await s().audience(admin, g, m);
    const outsider = await person();
    const names = (ids: string[]) =>
      [
        ids.includes(host) && 'host',
        ids.includes(sender) && 'sender',
        ids.includes(admin) && 'admin',
        ids.includes(blockedWithAdmin) && 'blockedWithAdmin',
        ids.includes(blockedWithSender) && 'blockedWithSender',
        ids.includes(plain) && 'plain',
      ].filter(Boolean);
    const all = ['host', 'sender', 'admin', 'blockedWithAdmin', 'plain'];
    expect({
      bySender: names(bySender),
      byAdmin: names(byAdmin),
      unknown: await s().audience(sender, g, crypto.randomUUID()),
      outsider: await sqlState(s().audience(outsider, g, m)),
    }).toEqual({ bySender: all, byAdmin: all, unknown: [], outsider: '42501' });
  });

  test('reach and rule 19 edges: a group in review or removed is not found; a blocked reactor is not counted; a reply to or a read at a blocked sender is refused', async () => {
    const host = await person();
    const [viewer, reactor, other] = [await person(), await person(), await person()];
    const review = await group(host, { status: 'pending_review' });
    const removed = await group(host, { status: 'removed' });
    for (const g0 of [review, removed]) await join(g0, viewer);
    const g = await group(host);
    for (const m of [viewer, reactor, other]) await join(g, m);
    const fromHost = idOf(await post(host, g, 'react here'));
    const fromReactor = idOf(await post(reactor, g, 'from the reactor'));
    await block(viewer, reactor);
    const counts = await withRemoteConfigForTest(
      { 'groups.reaction_set': ['👍'] },
      async () => {
        await s().react(reactor, g, fromHost, '👍');
        await s().react(other, g, fromHost, '👍');
        const seenByViewer = await s().list(viewer, g, undefined, 21);
        const seenByHost = await s().list(host, g, undefined, 21);
        const pick = (l: typeof seenByViewer) =>
          l.ok ? l.value.find((m) => m.id === fromHost)?.reactions : null;
        return { viewer: pick(seenByViewer), host: pick(seenByHost) };
      },
      ownerUrl,
    );
    expect({
      postInReview: result(await post(viewer, review, 'hi')),
      listInReview: result(await s().list(viewer, review, undefined, 21)),
      postInRemoved: result(await post(viewer, removed, 'hi')),
      listInRemoved: result(await s().list(viewer, removed, undefined, 21)),
      counts,
      replyToBlocked: result(await post(viewer, g, 'reply', { replyToId: fromReactor })),
      readAtBlocked: result(await s().read(viewer, g, fromReactor)),
    }).toEqual({
      postInReview: 'not found',
      listInReview: 'not found',
      postInRemoved: 'not found',
      listInRemoved: 'not found',
      counts: {
        viewer: [{ emoji: '👍', count: 1, mine: false }],
        host: [{ emoji: '👍', count: 2, mine: false }],
      },
      replyToBlocked: 'not found',
      readAtBlocked: 'message not in group',
    });
  });

  test('unread and audience edges: a member who left, a late joiner, a reader past it, a lifted block, an active block and the sender', async () => {
    const host = await person();
    const [sender, other, left, late, reader, lifted, blocked] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    for (const m of [sender, other, reader, lifted, blocked]) await join(g, m);
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at, left_at)
      VALUES (${g}, ${left}, 'member', 'left', now() - interval '1 hour', now() - interval '30 minutes')`;
    await owner`
      INSERT INTO blocks (blocker_id, blocked_id, surface, unblocked_at, unblock_via)
      VALUES (${lifted}, ${sender}, 'group', now(), 'blocked_list')`;
    await block(blocked, sender);
    await post(other, g, 'o1');
    const m = idOf(await post(sender, g, 'the message'));
    await s().read(reader, g, m);
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${g}, ${late}, 'member', 'active', now())`;
    await post(other, g, 'o2');
    const audience = await s().audience(sender, g, m);
    const before = await unread(g, host, sender, other, left, late, reader, lifted, blocked);
    await s().remove(host, g, m);
    const after = await unread(g, host, sender, other, left, late, reader, lifted, blocked);
    const liveNull = await sqlState(
      owner`UPDATE group_messages SET body = NULL WHERE group_id = ${g} AND body = 'o2'`,
    );
    expect({
      audience: {
        lifted: audience.includes(lifted),
        blocked: audience.includes(blocked),
        left: audience.includes(left),
        late: audience.includes(late),
      },
      before,
      after,
      liveNull,
    }).toEqual({
      audience: { lifted: true, blocked: false, left: false, late: true },
      // o1, m and o2 as each could see them: the one who left gets nothing; the late joiner only o2.
      before: {
        [host]: 3,
        [sender]: 2,
        [other]: 1,
        [left]: 0,
        [late]: 1,
        [reader]: 1,
        [lifted]: 3,
        [blocked]: 2,
      },
      // Only those who joined before m, had not read it and are not blocked with its sender lose one.
      after: {
        [host]: 2,
        [sender]: 2,
        [other]: 0,
        [left]: 0,
        [late]: 1,
        [reader]: 1,
        [lifted]: 2,
        [blocked]: 2,
      },
      liveNull: '55000',
    });
  });

  test('the mark-read recount leaves out deleted, own, pre-join and blocked messages', async () => {
    const host = await person();
    const [viewer, blockedSender] = [await person(), await person()];
    const g = await group(host);
    await join(g, blockedSender);
    const first = idOf(await post(host, g, 'first'));
    await post(host, g, 'before the viewer joined');
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${g}, ${viewer}, 'member', 'active', now())`;
    await block(viewer, blockedSender);
    await post(viewer, g, 'my own');
    const gone = idOf(await post(host, g, 'deleted later'));
    await post(blockedSender, g, 'from a blocked sender');
    await post(host, g, 'the one that counts');
    await s().remove(host, g, gone);
    // The viewer reads at a message from before they joined; only "the one that counts" remains.
    const read = await s().read(viewer, g, first);
    expect(read.ok && read.value.unreadCount).toBe(1);
  });

  test('DEC-031 (GAP-MOD12-12, P-1304): with the real entitlement read, an owner or admin whose plan lapsed cannot post in an admins-only group; a plain member is refused by role as before; Premium owners and admins post; in an everyone-posts group groups.post decides for every role', async () => {
    const premium = (id: string) =>
      setMemberRoleForTest(id, { role: 'CLASSIC', plan: 'premium' }, ownerUrl);
    const lapse = (id: string) =>
      setMemberRoleForTest(id, { role: 'ACTIVE', plan: 'free' }, ownerUrl);
    const host = await person();
    const [admin, member, paying] = [await person(), await person(), await person()];
    const adminsOnly = await group(host, { postRule: 'admins' });
    const everyone = await group(host);
    for (const g of [adminsOnly, everyone]) {
      await join(g, admin, 'admin');
      await join(g, member);
    }
    await join(everyone, paying);
    const service = createGroupsMessages({
      store: s(),
      flags: { isOn: () => Promise.resolve(true) },
      entitlements: createEntitlementResolver({ source: postgresEntitlementSource(database) }),
      abuse: { evaluate: () => Promise.resolve({ blocked: false, matches: [] }) } as never,
      limit: () => Promise.resolve({ outcome: 'allowed' }) as never,
      publish: () => Promise.resolve(),
      codec: groupMessagesCodec(),
      logger: createLogger('error'),
    });
    const attempt = (sender: string, groupId: string) =>
      service
        .send(sender, groupId, { client_msg_id: crypto.randomUUID(), body: 'hello' }, 'en')
        .then(
          () => 'ok',
          (error: unknown) =>
            error instanceof ProblemError
              ? [error.code, (error.details as { upsell?: string }).upsell ?? ''].join(' ')
              : 'error',
        );
    const round = async () => ({
      ownerAdminsOnly: await attempt(host, adminsOnly),
      adminAdminsOnly: await attempt(admin, adminsOnly),
      memberAdminsOnly: await attempt(member, adminsOnly),
      ownerEveryone: await attempt(host, everyone),
      adminEveryone: await attempt(admin, everyone),
      memberEveryone: await attempt(member, everyone),
    });
    for (const id of [host, admin, member]) await premium(id);
    const entitled = await round();
    for (const id of [host, admin, member]) await lapse(id);
    const lapsed = await round();
    const stored = async (sender: string, groupId: string) =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM group_messages WHERE group_id = ${groupId} AND sender_id = ${sender}`
      )[0]!.n;
    expect({
      entitled,
      lapsed,
      // A Premium member of the everyone-posts group is unaffected by the others' lapse.
      paying: await premium(paying).then(() => attempt(paying, everyone)),
      // Only the entitled round's posts were stored: the refusals reach no definer.
      stored: [
        await stored(host, adminsOnly),
        await stored(admin, adminsOnly),
        await stored(member, adminsOnly),
        await stored(member, everyone),
      ],
    }).toEqual({
      entitled: {
        ownerAdminsOnly: 'ok',
        adminAdminsOnly: 'ok',
        memberAdminsOnly: 'group_role_required ',
        ownerEveryone: 'ok',
        adminEveryone: 'ok',
        memberEveryone: 'ok',
      },
      lapsed: {
        ownerAdminsOnly: 'entitlement D15',
        adminAdminsOnly: 'entitlement D15',
        memberAdminsOnly: 'group_role_required ',
        ownerEveryone: 'entitlement D15',
        adminEveryone: 'entitlement D15',
        memberEveryone: 'entitlement D15',
      },
      paying: 'ok',
      stored: [1, 1, 0, 1],
    });
  });

  test('the post context: the post rule and an active role, else null', async () => {
    const host = await person();
    const outsider = await person();
    const g = await group(host, { postRule: 'admins' });
    expect([await s().context(host, g), await s().context(outsider, g)]).toEqual([
      { postRule: 'admins', role: 'owner' },
      null,
    ]);
  });

  test('rule 20 and GAP-MOD12-41 (P-0834): a reaction sends each member of the audience their own counts, never to the actor, a member blocked with the sender or one with groups.enabled off; a failed publish never fails the reaction', async () => {
    const host = await person();
    const [viewer, reactor, other, quiet, cut] = [
      await person(),
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    for (const m of [viewer, reactor, other, quiet, cut]) await join(g, m);
    const m = idOf(await post(host, g, 'react to this'));
    await block(viewer, reactor); // the viewer never counts the reactor's reaction
    await block(host, cut); // cut is outside the sender's audience
    const sent: [string, string, Record<string, unknown>][] = [];
    const service = (publishFails = false) =>
      createGroupsMessages({
        store: s(),
        flags: {
          isOn: (_flag: string, context?: { userId?: string }) =>
            Promise.resolve(context?.userId !== quiet),
        },
        entitlements: {
          resolve: () => Promise.resolve({ entitlements: { 'groups.post': true } }),
        } as never,
        abuse: { evaluate: () => Promise.resolve({ blocked: false, matches: [] }) } as never,
        limit: () => Promise.resolve({ outcome: 'allowed' }) as never,
        publish: (userId, frame) => {
          if (publishFails) return Promise.reject(new Error('down'));
          sent.push([userId, frame.type, frame.data]);
          return Promise.resolve();
        },
        codec: groupMessagesCodec(),
        logger: createLogger('error'),
      });
    const outcome = await withRemoteConfigForTest(
      { 'groups.reaction_set': ['👍'] },
      async () => {
        await service().react(reactor, g, m, '👍');
        sent.length = 0;
        await service().react(other, g, m, '👍');
        const afterReact = [...sent];
        sent.length = 0;
        await service().unreact(other, g, m);
        const afterUnreact = [...sent];
        const failing = await service(true).react(other, g, m, '👍');
        return { afterReact, afterUnreact, failing };
      },
      ownerUrl,
    );
    const byRecipient = (frames: typeof sent) =>
      Object.fromEntries(frames.map(([userId, , data]) => [userId, data.reactions]));
    expect(outcome.afterReact.every(([, type]) => type === 'group.message.reaction')).toBe(true);
    for (const [, , data] of [...outcome.afterReact, ...outcome.afterUnreact]) {
      expect(GroupMessageReactionDataSchema.safeParse(data).success).toBe(true);
      expect(data).toMatchObject({ group_id: g, message_id: m });
    }
    expect(byRecipient(outcome.afterReact)).toEqual({
      [host]: [{ emoji: '👍', count: 2 }],
      [viewer]: [{ emoji: '👍', count: 1 }],
      [reactor]: [{ emoji: '👍', count: 2 }],
    });
    expect(byRecipient(outcome.afterUnreact)).toEqual({
      [host]: [{ emoji: '👍', count: 1 }],
      [viewer]: [],
      [reactor]: [{ emoji: '👍', count: 1 }],
    });
    expect(outcome.failing.message_id).toBe(m);
  });
});
