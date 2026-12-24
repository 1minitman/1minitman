import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import {
  GROUP_DAYS_AFTER_DELETE,
  INVITE_DAYS,
  purgeDeletedGroups,
  purgeOldGroupInvites,
} from './group-purges';

// MOD-12-WRK-01 on PostgreSQL (P-0765; TRX-540; GAP-MOD12-12 (a); coordinator rulings of 21 Dec
// 2026): deleted groups go 30 days after deletion with everything that hangs off them, unless a
// check-in location, an open escalation or case, or a legal hold keeps them; invites go after 90
// days unless a hold covers either side. Fixtures are inserted with foreign-key triggers off (the
// rows they name need not exist); the purge itself runs as the worker login, so the cascades fire.
// Each test scopes the purge to its own groups.

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

describe.skipIf(!databaseTestsReady || !migrationUrl)('retention.purge MOD-12 parts', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const groups: string[] = [];
  const holds: string[] = [];
  const reports: string[] = [];
  const cases: string[] = [];
  const escalations: string[] = [];

  const raw = <T>(fn: (tx: postgres.TransactionSql) => Promise<T>) =>
    owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return fn(tx);
    }) as Promise<T>;

  /** A group deleted `deletedDaysAgo` days ago (null: live), with one message and one rule. */
  const group = async (deletedDaysAgo: number | null, ownerId = crypto.randomUUID()) => {
    const id = crypto.randomUUID();
    await raw(async (tx) => {
      await tx`
        INSERT INTO groups (id, owner_id, name, guidelines_accepted_at, status, deleted_at)
        VALUES (${id}::uuid, ${ownerId}::uuid, 'Purge test group', now(),
                ${deletedDaysAgo === null ? 'active' : 'deleted'},
                ${deletedDaysAgo === null ? null : ago(deletedDaysAgo)}::timestamptz)`;
      await tx`INSERT INTO group_rules (group_id, position, text) VALUES (${id}::uuid, 1, 'Be kind')`;
      await tx`
        INSERT INTO group_messages (group_id, id, created_at, sender_id, kind, body)
        VALUES (${id}::uuid, ${crypto.randomUUID()}::uuid, now(), ${ownerId}::uuid, 'text', 'Hello')`;
    });
    groups.push(id);
    return { id, ownerId };
  };
  const meetup = async (groupId: string) => {
    const id = crypto.randomUUID();
    await raw(
      (tx) => tx`
        INSERT INTO meetups (id, kind, group_id, title, created_by, venue_id, starts_at, ends_at)
        VALUES (${id}::uuid, 'group', ${groupId}::uuid, 'Picnic', ${crypto.randomUUID()}::uuid,
                ${crypto.randomUUID()}::uuid, ${ago(60)}::timestamptz, ${ago(59)}::timestamptz)`,
    );
    return id;
  };
  const checkin = async (meetupId: string, withLocation: boolean, userId = crypto.randomUUID()) => {
    const id = crypto.randomUUID();
    await raw(
      (tx) => tx`
        INSERT INTO safety_checkins (id, meetup_id, user_id, due_at, respond_by, last_coarse_location)
        VALUES (${id}::uuid, ${meetupId}::uuid, ${userId}::uuid, ${ago(60)}::timestamptz,
                ${ago(60)}::timestamptz + interval '30 minutes',
                ${withLocation ? 'SRID=4326;POINT(3.4 6.5)' : null}::geography)`,
    );
    return id;
  };
  const hold = async (scopeKind: string, scopeId: string, status = 'live') => {
    const [row] = await raw(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES (${scopeKind}, ${scopeId}::uuid, 'Synthetic hold for the group purge',
                ${crypto.randomUUID()}::uuid, now() + interval '30 days', ${status})
        RETURNING id::text AS id`,
    );
    holds.push(row!.id);
    return row!.id;
  };
  const report = async (subjectType: string, subjectId: string) => {
    const id = crypto.randomUUID();
    await raw(
      (tx) => tx`
        INSERT INTO reports (id, reporter_id, subject_type, subject_id, context, reason_key,
                             severity, sla_due_at)
        VALUES (${id}::uuid, ${crypto.randomUUID()}::uuid, ${subjectType}::report_subject_t,
                ${subjectId}::uuid, 'group_info', 'spam', 2, now() + interval '1 day')`,
    );
    reports.push(id);
    return id;
  };
  const exists = async (table: string, column: string, id: string) =>
    (await owner.unsafe(`SELECT 1 FROM ${table} WHERE ${column}::text = $1`, [id])).length > 0;
  const purge = (ids: string[]) => purgeDeletedGroups(worker, { onlyGroupIds: ids, batchSize: 2 });

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await owner`DELETE FROM legal_holds WHERE id = ANY (${`{${holds.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM safety_escalations WHERE id = ANY (${`{${escalations.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM moderation_cases WHERE id = ANY (${`{${cases.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM reports WHERE id = ANY (${`{${reports.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM groups WHERE id = ANY (${`{${groups.join(',')}}`}::uuid[])`;
    await owner.end();
    await worker.close();
  });

  test('a group deleted more than 30 days ago goes with its rules, messages, meet-ups and their expired check-ins; a newer one and a live one stay', async () => {
    const old = await group(GROUP_DAYS_AFTER_DELETE + 1);
    const m = await meetup(old.id);
    // A check-in whose location safety.location.purge has already removed: nothing keeps it.
    const expired = await checkin(m, false);
    const recent = await group(GROUP_DAYS_AFTER_DELETE - 1);
    const live = await group(null);
    expect(await purge([old.id, recent.id, live.id])).toEqual({ groups: 1, requests: 0, held: 0 });
    expect(await exists('groups', 'id', old.id)).toBe(false);
    expect(await exists('group_rules', 'group_id', old.id)).toBe(false);
    expect(await exists('group_messages', 'group_id', old.id)).toBe(false);
    expect(await exists('meetups', 'id', m)).toBe(false);
    expect(await exists('safety_checkins', 'id', expired)).toBe(false);
    expect(await exists('groups', 'id', recent.id)).toBe(true);
    expect(await exists('groups', 'id', live.id)).toBe(true);
    // A second run finds nothing more.
    expect(await purge([old.id, recent.id, live.id])).toEqual({ groups: 0, requests: 0, held: 0 });
  });

  test('held: a check-in location not yet purged, an open escalation, a hold on a member who checked in', async () => {
    const located = await group(100);
    await checkin(await meetup(located.id), true);
    const escalated = await group(100);
    const em = await meetup(escalated.id);
    const [esc] = await raw(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO safety_escalations (user_id, kind, meetup_id, status)
        VALUES (${crypto.randomUUID()}::uuid, 'missed_checkin', ${em}::uuid, 'open')
        RETURNING id::text AS id`,
    );
    escalations.push(esc!.id);
    const heldMember = crypto.randomUUID();
    const memberHeld = await group(100);
    await checkin(await meetup(memberHeld.id), false, heldMember);
    await hold('user', heldMember);
    const ids = [located.id, escalated.id, memberHeld.id];
    expect(await purge(ids)).toEqual({ groups: 0, requests: 0, held: 3 });
    for (const id of ids) expect(await exists('groups', 'id', id)).toBe(true);
    // Once the escalation is resolved, that group goes.
    await owner`
      UPDATE safety_escalations
         SET status = 'resolved', resolved_at = now(), outcome = 'member_safe'
       WHERE id = ${esc!.id}::uuid`;
    expect(await purge(ids)).toEqual({ groups: 1, requests: 0, held: 2 });
    expect(await exists('groups', 'id', escalated.id)).toBe(false);
  });

  test('held: a legal hold on the owner, or on a report about the group, a message or a meet-up; an open case on such a report', async () => {
    const owned = await group(100);
    await hold('user', owned.ownerId);
    const reported = await group(100);
    await hold('report', await report('group', reported.id));
    const messageReported = await group(100);
    const [msg] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM group_messages WHERE group_id = ${messageReported.id}::uuid`;
    await hold('report', await report('group_message', msg!.id));
    const meetupReported = await group(100);
    await hold('report', await report('meetup', await meetup(meetupReported.id)));
    const underReview = await group(100);
    const r = await report('group', underReview.id);
    const [c] = await raw(
      (tx) => tx<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, source_table, source_id, sla_due_at, status)
        VALUES ('group_review', 'reports', ${r}::uuid, now() + interval '1 day', 'queued')
        RETURNING id::text AS id`,
    );
    cases.push(c!.id);
    const ids = [owned.id, reported.id, messageReported.id, meetupReported.id, underReview.id];
    expect(await purge(ids)).toEqual({ groups: 0, requests: 0, held: 5 });
    // Once the case is no longer open (here: gone), it keeps nothing.
    await owner`DELETE FROM moderation_cases WHERE id = ${c!.id}::uuid`;
    expect(await purge(ids)).toEqual({ groups: 1, requests: 0, held: 4 });
  });

  // Coordinator, 21 Dec 2026 (review of #758): a member's membership rows and messages are their
  // data, so a `user` hold (live or pending approval) on any author or any member, current or past,
  // keeps the whole group.
  test('held: a hold on an ordinary author (live or pending approval), on a past member, or pending approval on a current member', async () => {
    // An author with no membership row: only the author clause can keep the group.
    const authoredBy = async (author: string) => {
      const g = await group(100);
      await raw(
        (tx) => tx`
          INSERT INTO group_messages (group_id, id, created_at, sender_id, kind, body)
          VALUES (${g.id}::uuid, ${crypto.randomUUID()}::uuid, now(), ${author}::uuid,
                  'text', 'Hi all')`,
      );
      return g;
    };
    const author = crypto.randomUUID();
    const authored = await authoredBy(author);
    await hold('user', author);
    const pendingAuthor = crypto.randomUUID();
    const authoredPending = await authoredBy(pendingAuthor);
    await hold('user', pendingAuthor, 'pending_approval');
    const member = async (groupId: string, status: string) => {
      const userId = crypto.randomUUID();
      await raw(
        (tx) => tx`
          INSERT INTO group_members (group_id, user_id, role, status, joined_at, left_at)
          VALUES (${groupId}::uuid, ${userId}::uuid, 'member', ${status}::group_member_status_t,
                  now() - interval '200 days',
                  ${status === 'left' ? ago(150) : null}::timestamptz)`,
      );
      return userId;
    };
    const leftGroup = await group(100);
    await hold('user', await member(leftGroup.id, 'left'));
    const pendingHold = await group(100);
    await hold('user', await member(pendingHold.id, 'active'), 'pending_approval');
    // A rejected hold protects nothing: that member's group goes.
    const rejected = await group(100);
    await hold('user', await member(rejected.id, 'active'), 'rejected');
    const ids = [authored.id, authoredPending.id, leftGroup.id, pendingHold.id, rejected.id];
    expect(await purge(ids)).toEqual({ groups: 1, requests: 0, held: 4 });
    expect(await exists('groups', 'id', rejected.id)).toBe(false);
    for (const id of [authored.id, authoredPending.id, leftGroup.id, pendingHold.id]) {
      expect(await exists('groups', 'id', id)).toBe(true);
    }
  });

  test('GAP-MOD12-13 (P-0835): a group with group-member DM requests is purged without error; the requests go, the chats they opened stay; a held sender keeps the group', async () => {
    const conversations: string[] = [];
    /** A group-member DM request in `group` and the chat it opened (`status` decides responded_at). */
    const request = async (
      groupId: string,
      status: 'pending' | 'accepted',
      sender = crypto.randomUUID(),
    ) => {
      const recipient = crypto.randomUUID();
      const [a, b] = sender < recipient ? [sender, recipient] : [recipient, sender];
      const conversation = crypto.randomUUID();
      const id = crypto.randomUUID();
      await raw(async (tx) => {
        await tx`
          INSERT INTO conversations (id, kind, user_a, user_b, state)
          VALUES (${conversation}::uuid, 'group_dm', ${a}::uuid, ${b}::uuid,
                  ${status === 'accepted' ? 'open' : 'request'}::conversation_state_t)`;
        await tx`
          INSERT INTO dm_requests (id, conversation_id, sender_id, recipient_id, kind, note, group_id,
                                   status, responded_at, created_at)
          VALUES (${id}::uuid, ${conversation}::uuid, ${sender}::uuid, ${recipient}::uuid,
                  'group_member', 'Hi from the group', ${groupId}::uuid, ${status}::dm_status_t,
                  ${status === 'accepted' ? ago(40) : null}::timestamptz, ${ago(45)}::timestamptz)`;
      });
      conversations.push(conversation);
      return { id, conversation };
    };
    try {
      const gone = await group(GROUP_DAYS_AFTER_DELETE + 5);
      const pending = await request(gone.id, 'pending');
      const accepted = await request(gone.id, 'accepted');
      const kept = await group(GROUP_DAYS_AFTER_DELETE + 5);
      const heldSender = crypto.randomUUID();
      const heldRequest = await request(kept.id, 'accepted', heldSender);
      await hold('user', heldSender);
      expect(await purge([gone.id, kept.id])).toEqual({ groups: 1, requests: 2, held: 1 });
      expect(await exists('groups', 'id', gone.id)).toBe(false);
      for (const r of [pending, accepted]) {
        expect(await exists('dm_requests', 'id', r.id)).toBe(false);
        expect(await exists('conversations', 'id', r.conversation)).toBe(true);
      }
      expect(await exists('groups', 'id', kept.id)).toBe(true);
      expect(await exists('dm_requests', 'id', heldRequest.id)).toBe(true);
    } finally {
      await owner`DELETE FROM conversations WHERE id = ANY (${`{${conversations.join(',')}}`}::uuid[])`;
    }
  });

  test('invites go 90 days after sending in any state, unless a hold covers the inviter or the invitee', async () => {
    const g = await group(null);
    const invite = async (
      daysAgo: number,
      inviter = crypto.randomUUID(),
      invitee = crypto.randomUUID(),
    ) => {
      const id = crypto.randomUUID();
      await raw(
        (tx) => tx`
          INSERT INTO group_invites (id, group_id, inviter_id, invitee_id, status, created_at,
                                     expires_at)
          VALUES (${id}::uuid, ${g.id}::uuid, ${inviter}::uuid, ${invitee}::uuid, 'declined',
                  ${ago(daysAgo)}::timestamptz, ${ago(daysAgo - 14)}::timestamptz)`,
      );
      return id;
    };
    const old = await invite(INVITE_DAYS + 1);
    const young = await invite(INVITE_DAYS - 1);
    const heldInviter = crypto.randomUUID();
    const heldInvitee = crypto.randomUUID();
    const byHeldInviter = await invite(INVITE_DAYS + 5, heldInviter);
    const toHeldInvitee = await invite(INVITE_DAYS + 5, undefined, heldInvitee);
    await hold('user', heldInviter);
    await hold('user', heldInvitee);
    expect(await purgeOldGroupInvites(worker, { onlyGroupIds: [g.id], batchSize: 1 })).toEqual({
      invites: 1,
    });
    expect(await exists('group_invites', 'id', old)).toBe(false);
    for (const id of [young, byHeldInviter, toHeldInvitee]) {
      expect(await exists('group_invites', 'id', id)).toBe(true);
    }
    expect(await purgeOldGroupInvites(worker, { onlyGroupIds: [g.id] })).toEqual({ invites: 0 });
  });
});
