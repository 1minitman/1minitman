import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { postgresGroupsMessagesStore } from './index';

// MOD-12-API-07 (P-0576; TRX-361; MOD-12 plan §2) on PostgreSQL through the member login: 0171's
// post_group_system_message(). A card is kind system with no sender or body, the meet-up and the
// pin; one per group and meet-up; refused for another group's or a cancelled meet-up, an actor
// outside the group and a paused group; it never moves an unread count, in the recount or on
// delete; every active member sees it and is in its audience, blocks with the actor or not.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!memberUrl || !ownerUrl)('group system messages through the member login', () => {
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
      await owner`DELETE FROM group_message_client_ids WHERE sender_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_messages WHERE group_id IN (${groups})`;
      await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
      await owner`DELETE FROM group_members WHERE group_id IN (${groups})`;
      await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  const person = async () => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gsys.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
    users.push(row!.id);
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${letters(`Sys${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    await setMemberRoleForTest(row!.id, { role: 'ACTIVE', grant: { source: 'badge' } }, ownerUrl);
    return row!.id;
  };
  const group = async (ownerId: string, options: { joinRule?: string; status?: string } = {}) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at)
      VALUES (${ownerId}, ${letters(`System ${run} ${n}`)}, ${options.status ?? 'active'},
              ${options.joinRule ?? 'public'}, now())
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now() - interval '1 hour')`;
    return row!.id;
  };
  const join = async (groupId: string, userId: string) => {
    await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${groupId}, ${userId}, 'member', 'active', now() - interval '1 hour')`;
    await owner`UPDATE groups SET member_count = member_count + 1 WHERE id = ${groupId}`;
  };
  const meetup = async (groupId: string, by: string, cancelled = false) =>
    (
      await owner<{ id: string }[]>`
        INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status,
                             cancelled_at)
        SELECT 'group', 'Book swap', ${by}, v.id, ${groupId}, now() + interval '1 day',
               now() + interval '1 day 2 hours', ${cancelled ? 'cancelled' : 'scheduled'},
               ${cancelled ? new Date() : null}
          FROM venues v ORDER BY v.id LIMIT 1
        RETURNING id::text AS id`
    )[0]!.id;
  const unread = async (groupId: string, ...ids: string[]) =>
    (
      await owner<{ user_id: string; n: number }[]>`
        SELECT user_id::text AS user_id, unread_count AS n FROM group_members
         WHERE group_id = ${groupId} AND user_id = ANY(${ids}::uuid[])`
    ).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.user_id]: r.n }), {});
  const result = <T>(outcome: { ok: true; value: T } | { ok: false; refusal: string }) =>
    outcome.ok ? 'ok' : outcome.refusal;
  const s = () => postgresGroupsMessagesStore(database);
  const post = (sender: string, groupId: string, body: string) =>
    s().send(sender, groupId, {
      clientMsgId: crypto.randomUUID(),
      body,
      replyToId: null,
      safetyFlags: [],
    });
  const idOf = (sent: { ok: true; value: { messageId: string } } | { ok: false }) =>
    sent.ok ? sent.value.messageId : '';

  test('a card: kind system, no sender or body, the meet-up and the pin; one per group and meet-up; the refusals', async () => {
    const host = await person();
    const [creator, outsider, plain, admin] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(host);
    const other = await group(host);
    const inviteOnly = await group(host, { joinRule: 'invite' });
    const paused = await group(host);
    await join(g, creator);
    await join(g, plain);
    await join(g, admin);
    await owner`UPDATE group_members SET role = 'admin' WHERE group_id = ${g} AND user_id = ${admin}`;
    await join(paused, creator);
    const m = await meetup(g, creator);
    // The meet-up's creator, or the owner or an admin (api-coordinator, 15 Dec 2026).
    const notCreator = await s().postSystem(plain, g, await meetup(g, creator), false);
    const byAdmin = await s().postSystem(admin, g, await meetup(g, creator), false);
    const first = await s().postSystem(creator, g, m, true);
    const again = await s().postSystem(host, g, m, false);
    const id = idOf(first);
    const [row] = await owner<
      {
        kind: string;
        sender: string | null;
        body: string | null;
        meetup: string;
        pinned: boolean;
      }[]
    >`
      SELECT kind::text AS kind, sender_id::text AS sender, body, meetup_id::text AS meetup,
             is_pinned AS pinned
        FROM group_messages WHERE id = ${id}`;
    const pausedMeetup = await meetup(paused, creator);
    await owner`UPDATE groups SET status = 'paused' WHERE id = ${paused}`;
    expect({
      first: first.ok && first.value.replayed,
      again: again.ok && [again.value.messageId === id, again.value.replayed],
      row,
      otherGroupsMeetup: result(await s().postSystem(host, other, m, false)),
      cancelled: result(await s().postSystem(creator, g, await meetup(g, creator, true), false)),
      unknown: result(await s().postSystem(creator, g, crypto.randomUUID(), false)),
      outsider: result(await s().postSystem(outsider, g, m, false)),
      inviteOnlyOutsider: result(
        await s().postSystem(outsider, inviteOnly, await meetup(inviteOnly, host), false),
      ),
      paused: result(await s().postSystem(creator, paused, pausedMeetup, false)),
      notCreator: result(notCreator),
      byAdmin: result(byAdmin),
    }).toEqual({
      first: false,
      again: [true, true],
      row: { kind: 'system', sender: null, body: null, meetup: m, pinned: true },
      otherGroupsMeetup: 'not found',
      cancelled: 'not found',
      unknown: 'not found',
      outsider: 'group role required',
      inviteOnlyOutsider: 'not found',
      paused: 'group paused',
      notCreator: 'group role required',
      byAdmin: 'ok',
    });
  });

  test('a card never moves an unread count: not on post, not in the recount, not on delete', async () => {
    const host = await person();
    const [creator, reader, idle] = [await person(), await person(), await person()];
    const g = await group(host);
    for (const m of [creator, reader, idle]) await join(g, m);
    const before = idOf(await post(host, g, 'before'));
    const afterPost = await unread(g, creator, reader, idle);
    const cardId = idOf(await s().postSystem(creator, g, await meetup(g, creator), true));
    const afterCard = await unread(g, creator, reader, idle);
    await s().read(reader, g, before);
    const afterRecount = await unread(g, reader);
    const removed = await s().remove(host, g, cardId);
    const afterDelete = await unread(g, creator, reader, idle);
    expect({ afterPost, afterCard, afterRecount, removed: result(removed), afterDelete }).toEqual({
      afterPost: { [creator]: 1, [reader]: 1, [idle]: 1 },
      afterCard: { [creator]: 1, [reader]: 1, [idle]: 1 },
      // The card after "before" is not counted.
      afterRecount: { [reader]: 0 },
      removed: 'ok',
      afterDelete: { [creator]: 1, [reader]: 0, [idle]: 1 },
    });
  });

  test('every active member sees the card and is in its audience, blocked with the actor or not', async () => {
    const host = await person();
    const [creator, blockedWithCreator] = [await person(), await person()];
    const g = await group(host);
    await join(g, creator);
    await join(g, blockedWithCreator);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface)
                VALUES (${blockedWithCreator}, ${creator}, 'group')`;
    const cardId = idOf(await s().postSystem(creator, g, await meetup(g, creator), true));
    const listed = await s().list(blockedWithCreator, g, undefined, 21);
    const audience = await s().audience(creator, g, cardId);
    expect({
      listed: listed.ok && listed.value.map((m) => [m.kind, m.meetupId !== null, m.isPinned]),
      audience: [host, creator, blockedWithCreator].map((id) => audience.includes(id)),
    }).toEqual({ listed: [['system', true, true]], audience: [true, true, true] });
  });
});
