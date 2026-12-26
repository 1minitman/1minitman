import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest, withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import {
  postgresGroupsInvitesStore,
  postgresGroupsManageStore,
  postgresGroupsMessagesStore,
} from './index';

// MOD-12-API-08 (P-0580; rules 17–19; GAP-MOD12-05, -38, -45; TRX-365) on PostgreSQL through the
// member login: 0175's definers. Owner-only edit with the version check, rule 18's return to
// review, active↔paused only; delete once; roles and transfer to an active admin, never across a
// block; pins by the owner, an admin or a card's creator up to groups.pinned_max; the strip; the
// group.updated audience with each member's own row.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!memberUrl || !ownerUrl)(
  'group owner and admin controls through the member login',
  () => {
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
        await owner`DELETE FROM group_rules WHERE group_id IN (${groups})`;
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
      VALUES (${`gman.${run}.${n}@example.test`}, 'NG', 'active', 'Ivy')
      RETURNING id::text AS id`;
      users.push(row!.id);
      await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${letters(`Man${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
      await setMemberRoleForTest(row!.id, { role: 'ACTIVE', grant: { source: 'badge' } }, ownerUrl);
      return row!.id;
    };
    const group = async (ownerId: string, status = 'active') => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at, review_note_key,
                          rename_requested_at)
      VALUES (${ownerId}, ${letters(`Manage ${run} ${n}`)}, ${status}, 'public', now(),
              'groups.review.rename', now())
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
    const version = async (groupId: string) =>
      (
        await owner<{ v: string }[]>`
        SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS v FROM groups
         WHERE id = ${groupId}`
      )[0]!.v;
    const groupRow = async (groupId: string) =>
      (
        await owner<
          {
            name: string;
            status: string;
            description: string | null;
            owner_id: string;
            note: string | null;
            asked: boolean;
            rules: string[];
          }[]
        >`
        SELECT g.name, g.status::text AS status, g.description, g.owner_id::text AS owner_id,
               g.review_note_key AS note, g.rename_requested_at IS NOT NULL AS asked,
               coalesce((SELECT array_agg(r.text ORDER BY r.position) FROM group_rules r
                          WHERE r.group_id = g.id), '{}') AS rules
          FROM groups g WHERE g.id = ${groupId}`
      )[0]!;
    const roles = async (groupId: string) =>
      Object.fromEntries(
        (
          await owner<{ user_id: string; role: string }[]>`
          SELECT user_id::text AS user_id, role::text AS role FROM group_members
           WHERE group_id = ${groupId} AND status = 'active'`
        ).map((r) => [r.user_id, r.role]),
      );
    const result = <T>(outcome: { ok: true; value: T } | { ok: false; refusal: string }) =>
      outcome.ok ? 'ok' : outcome.refusal;
    const s = () => postgresGroupsManageStore(database);
    const messages = () => postgresGroupsMessagesStore(database);
    const post = async (sender: string, groupId: string, body: string) => {
      const sent = await messages().send(sender, groupId, {
        clientMsgId: crypto.randomUUID(),
        body,
        replyToId: null,
        safetyFlags: [],
      });
      return sent.ok ? sent.value.messageId : '';
    };

    test('P-1018 (0295): edit, the pinned strip and the member list answer an outsider of a hidden group, or a member the owner blocked, as not found; a visible group, by role', async () => {
      const host = await person();
      const [outsider, member] = [await person(), await person()];
      const pub = await group(host);
      const paused = await group(host, 'paused');
      const review = await group(host, 'pending_review');
      await join(pub, member);
      await block(host, member);
      const members = (who: string, groupId: string) =>
        postgresGroupsInvitesStore(database).members(who, groupId, 'active', undefined, 21);
      const answers = async (who: string, groupId: string) => [
        result(await s().update(who, groupId, await version(groupId), { description: 'x' })),
        result(await s().pinned(who, groupId)),
        result(await members(who, groupId)),
      ];
      const none = ['not found', 'not found', 'not found'];
      expect({
        // The positive control: a group the read shows the outsider.
        visible: await answers(outsider, pub),
        paused: await answers(outsider, paused),
        review: await answers(outsider, review),
        // Edit runs the manage room, which now refuses a pair blocked with the owner as the others do.
        blockedByOwner: result(
          await s().update(member, pub, await version(pub), { description: 'x' }),
        ),
      }).toEqual({
        visible: ['group role required', 'group role required', 'group role required'],
        paused: none,
        review: none,
        blockedByOwner: 'not found',
      });
    });

    test('edit: owner only, the version, rule 18 back to review, active↔paused only, rules replaced, the name CHECK', async () => {
      const host = await person();
      const admin = await person();
      const g = await group(host);
      await join(g, admin, 'admin');
      const notOwner = await s().update(admin, g, await version(g), { description: 'x' });
      const stale = await s().update(host, g, '1', { description: 'x' });
      const paused = await s().update(host, g, await version(g), {
        description: 'Books and tea',
        rules: ['Be kind', 'No spoilers'],
        status: 'paused',
      });
      const afterPause = await groupRow(g);
      const versionAfterPause = await version(g);
      const resumed = await s().update(host, g, await version(g), { status: 'active', rules: [] });
      const cleared = await s().update(host, g, await version(g), { description: null });
      const afterClear = await groupRow(g);
      const tooMany = await s().update(host, g, await version(g), {
        rules: ['aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff'],
      });
      const contact = await s().update(host, g, await version(g), { name: 'Call 08012345678' });
      const renamed = await s().update(host, g, await version(g), { name: 'Book Club Lagos' });
      const afterRename = await groupRow(g);
      const pauseInReview = await s().update(host, g, await version(g), { status: 'paused' });
      const deletedStatus = await s().update(host, g, await version(g), {
        status: 'deleted' as never,
      });
      expect({
        notOwner: result(notOwner),
        stale: result(stale),
        paused: [
          result(paused),
          paused.ok && paused.value === versionAfterPause ? 'new version' : 'old',
        ],
        afterPause: [afterPause.status, afterPause.description, afterPause.rules],
        resumed: [result(resumed), (await groupRow(g)).rules],
        cleared: [result(cleared), afterClear.description, afterClear.status],
        tooMany: result(tooMany),
        contact: result(contact),
        renamed: result(renamed),
        afterRename: [afterRename.name, afterRename.status, afterRename.note, afterRename.asked],
        pauseInReview: result(pauseInReview),
        deletedStatus: result(deletedStatus),
      }).toEqual({
        notOwner: 'group role required',
        stale: 'stale',
        paused: ['ok', 'new version'],
        afterPause: ['paused', 'Books and tea', ['Be kind', 'No spoilers']],
        resumed: ['ok', []],
        cleared: ['ok', null, 'active'],
        tooMany: 'too many rules',
        contact: 'name contact',
        renamed: 'ok',
        afterRename: ['Book Club Lagos', 'pending_review', null, false],
        pauseInReview: 'illegal state',
        deletedStatus: 'illegal state',
      });
    });

    test('delete once, owner only; the audience still hears it, each with their own row, never a blocked pair', async () => {
      const host = await person();
      const [admin, plain, blockedWithHost] = [await person(), await person(), await person()];
      const g = await group(host);
      await join(g, admin, 'admin');
      await join(g, plain);
      await join(g, blockedWithHost);
      await block(blockedWithHost, host);
      const byAdmin = await s().remove(admin, g);
      const first = await s().remove(host, g);
      const again = await s().remove(host, g);
      const audience = await s().audience(host, g);
      const byId = Object.fromEntries(audience.map((a) => [a.userId, a.membership.role]));
      expect({
        byAdmin: result(byAdmin),
        first: first.ok && first.value,
        again: again.ok && again.value,
        status: (await groupRow(g)).status,
        groupStatus: await s().status(host, g),
        audience: byId,
        outsider: await s()
          .audience(await person(), g)
          .then(
            () => 'ok',
            () => 'refused',
          ),
      }).toEqual({
        byAdmin: 'group role required',
        first: true,
        again: false,
        status: 'deleted',
        groupStatus: 'deleted',
        audience: { [host]: 'owner', [admin]: 'admin', [plain]: 'member' },
        outsider: 'refused',
      });
    });

    test('roles and transfer: owner only, active members, never the owner, never across a block; transfer to an admin only', async () => {
      const host = await person();
      const [a, b, blockedWithHost] = [await person(), await person(), await person()];
      const g = await group(host);
      await join(g, a);
      await join(g, b);
      await join(g, blockedWithHost, 'admin');
      await block(host, blockedWithHost);
      const promote = await s().setRole(host, g, a, 'admin');
      const byAdmin = await s().setRole(a, g, b, 'admin');
      const ownRole = await s().setRole(host, g, host, 'member');
      const blockedRole = await s().setRole(host, g, blockedWithHost, 'member');
      const toMember = await s().transfer(host, g, b);
      const toBlocked = await s().transfer(host, g, blockedWithHost);
      const transferred = await s().transfer(host, g, a);
      const exOwnerEdits = await s().update(host, g, await version(g), { description: 'x' });
      const demote = await s().setRole(a, g, host, 'member');
      expect({
        promote: result(promote),
        byAdmin: result(byAdmin),
        ownRole: result(ownRole),
        blockedRole: result(blockedRole),
        toMember: result(toMember),
        toBlocked: result(toBlocked),
        transferred: result(transferred),
        owner: (await groupRow(g)).owner_id === a,
        exOwnerEdits: result(exOwnerEdits),
        demote: result(demote),
        roles: await roles(g),
      }).toEqual({
        promote: 'ok',
        byAdmin: 'group role required',
        ownRole: 'illegal state',
        blockedRole: 'not found',
        toMember: 'illegal state',
        toBlocked: 'not found',
        transferred: 'ok',
        owner: true,
        exOwnerEdits: 'group role required',
        demote: 'ok',
        roles: { [host]: 'member', [a]: 'owner', [b]: 'member', [blockedWithHost]: 'admin' },
      });
    });

    test('review edges: an admin cannot transfer or set an owner; no self-set removed or review; a deleted group and a member who left reach nothing; a same name stays live; pins and the strip; the audience', async () => {
      const host = await person();
      const [admin, plain, other, leftAdmin, outsider, creator] = [
        await person(),
        await person(),
        await person(),
        await person(),
        await person(),
        await person(),
      ];
      const g = await group(host);
      await join(g, admin, 'admin');
      await join(g, plain);
      await join(g, other);
      await join(g, creator);
      await join(g, leftAdmin, 'admin');
      await owner`UPDATE group_members SET status = 'left', left_at = now() WHERE group_id = ${g} AND user_id = ${leftAdmin}`;
      const name = (await groupRow(g)).name;
      const adminTransfers = await s().transfer(admin, g, plain);
      const ownerRole = await s().setRole(host, g, plain, 'owner' as never);
      const selfRemoved = await s().update(host, g, await version(g), {
        status: 'removed' as never,
      });
      const selfReview = await s().update(host, g, await version(g), {
        status: 'pending_review' as never,
      });
      const sameName = await s().update(host, g, await version(g), { name });
      const afterSameName = (await groupRow(g)).status;
      const leftAdminRole = await s().setRole(leftAdmin, g, plain, 'admin');
      const fromBlocked = await post(other, g, 'from other');
      const [meetup] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
      SELECT 'group', 'Book swap', ${creator}, v.id, ${g}, now() + interval '1 day',
             now() + interval '1 day 2 hours', 'scheduled'
        FROM venues v ORDER BY v.id LIMIT 1
      RETURNING id::text AS id`;
      const card = await messages().postSystem(creator, g, meetup!.id, false);
      const cardId = card.ok ? card.value.messageId : '';
      await block(admin, other);
      const pinBlocked = await s().pin(admin, g, fromBlocked, true);
      const plainPinsCard = await s().pin(plain, g, cardId, true);
      const outcome = await withRemoteConfigForTest(
        { 'groups.pinned_max': 2 },
        async () => {
          const one = await post(host, g, 'one');
          const two = await post(host, g, 'two');
          const three = await post(host, g, 'three');
          await s().pin(host, g, one, true);
          await s().pin(host, g, two, true);
          await messages().remove(host, g, two);
          return result(await s().pin(host, g, three, true));
        },
        ownerUrl,
      );
      const stripOutsider = await s().pinned(outsider, g);
      const audience = (await s().audience(host, g)).map((a) => a.userId);
      await s().remove(host, g);
      const deletedEdit = await s().update(host, g, await version(g), { description: 'x' });
      const deletedRole = await s().setRole(host, g, plain, 'admin');
      const deletedTransfer = await s().transfer(host, g, admin);
      expect({
        adminTransfers: result(adminTransfers),
        ownerRole: result(ownerRole),
        selfRemoved: result(selfRemoved),
        selfReview: result(selfReview),
        sameName: [result(sameName), afterSameName],
        leftAdminRole: result(leftAdminRole),
        pinBlocked: result(pinBlocked),
        plainPinsCard: result(plainPinsCard),
        deletedPinDoesNotCount: outcome,
        stripOutsider: result(stripOutsider),
        leftInAudience: audience.includes(leftAdmin),
        deleted: [result(deletedEdit), result(deletedRole), result(deletedTransfer)],
        roles: (await roles(g))[plain],
      }).toEqual({
        adminTransfers: 'group role required',
        ownerRole: 'illegal state',
        selfRemoved: 'illegal state',
        selfReview: 'illegal state',
        sameName: ['ok', 'active'],
        leftAdminRole: 'group role required',
        pinBlocked: 'not found',
        plainPinsCard: 'group role required',
        deletedPinDoesNotCount: 'ok',
        stripOutsider: 'group role required',
        leftInAudience: false,
        deleted: ['not found', 'not found', 'not found'],
        roles: 'member',
      });
    });

    test('pins: the owner, an admin or a card creator; up to groups.pinned_max; the strip newest first, no blocked pair, no deleted', async () => {
      const host = await person();
      const [admin, plain, creator, viewer] = [
        await person(),
        await person(),
        await person(),
        await person(),
      ];
      const g = await group(host);
      await join(g, admin, 'admin');
      for (const m of [plain, creator, viewer]) await join(g, m);
      const [m1, m2, m3] = [
        await post(host, g, 'one'),
        await post(plain, g, 'two'),
        await post(host, g, 'three'),
      ];
      const [meetup] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
      SELECT 'group', 'Book swap', ${creator}, v.id, ${g}, now() + interval '1 day',
             now() + interval '1 day 2 hours', 'scheduled'
        FROM venues v ORDER BY v.id LIMIT 1
      RETURNING id::text AS id`;
      const card = await messages().postSystem(creator, g, meetup!.id, false);
      const cardId = card.ok ? card.value.messageId : '';
      const outcomes = await withRemoteConfigForTest(
        { 'groups.pinned_max': 2 },
        async () => {
          const byPlain = await s().pin(plain, g, m1, true);
          const byAdmin = await s().pin(admin, g, m1, true);
          const repeat = await s().pin(admin, g, m1, true);
          const byCreator = await s().pin(creator, g, cardId, true);
          const overLimit = await s().pin(host, g, m3, true);
          const unpinned = await s().pin(host, g, m1, false);
          const second = await s().pin(host, g, m2, true);
          await block(viewer, plain);
          const stripForViewer = await s().pinned(viewer, g);
          const stripForHost = await s().pinned(host, g);
          // A lowered limit hides no pin (reviewer-agent, 16 Dec 2026); the helper restores the value.
          await owner`UPDATE remote_config SET value = '1'::jsonb WHERE key = 'groups.pinned_max'`;
          const loweredStrip = await s().pinned(host, g);
          const loweredPin = await s().pin(host, g, m1, true);
          await messages().remove(host, g, cardId);
          const afterDelete = await s().pinned(host, g);
          const deletedPin = await s().pin(host, g, cardId, false);
          return {
            byPlain: result(byPlain),
            byAdmin: byAdmin.ok && byAdmin.value,
            repeat: repeat.ok && repeat.value,
            byCreator: result(byCreator),
            overLimit: result(overLimit),
            unpinned: unpinned.ok && unpinned.value,
            second: result(second),
            stripForViewer: stripForViewer.ok && stripForViewer.value.map((m) => m.kind),
            stripForHost: stripForHost.ok && stripForHost.value.map((m) => m.body ?? m.kind),
            loweredStrip: loweredStrip.ok && loweredStrip.value.length,
            loweredPin: result(loweredPin),
            afterDelete: afterDelete.ok && afterDelete.value.map((m) => m.body),
            deletedPin: result(deletedPin),
          };
        },
        ownerUrl,
      );
      expect({ ...outcomes, cardOf: await s().cardOf(host, g, meetup!.id) }).toEqual({
        byPlain: 'group role required',
        byAdmin: true,
        repeat: false,
        byCreator: 'ok',
        overLimit: 'pin limit',
        unpinned: true,
        second: 'ok',
        // The viewer blocked the sender of "two": only the card is in their strip.
        stripForViewer: ['system'],
        // Newest first: the card came after "two".
        stripForHost: ['system', 'two'],
        loweredStrip: 2,
        loweredPin: 'pin limit',
        afterDelete: ['two'],
        deletedPin: 'not found',
        // A deleted card is out of sight: MOD-13's port then answers false.
        cardOf: null,
      });
    });
  },
);
