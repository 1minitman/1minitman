import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createReports, type Reports } from './application/reports';
import { postgresReportStore } from './infrastructure/report-store';

// P-0738 (TRX-516; GAP-MOD09-35; coordinator, 21 Dec 2026): reports of a group message, a meet-up
// and a group, filed as the member (RLS) on PostgreSQL. Fixtures are written as the worker.

const urls = { member: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = Boolean(urls.member && urls.worker);

describe.skipIf(!ready)('P-0738: group, group-message and meet-up report subjects', () => {
  let member: Database;
  let worker: Database;
  let reports: Reports;
  const users: string[] = [];
  const groups: string[] = [];
  let venue = '';

  const person = async () => {
    const id = crypto.randomUUID();
    users.push(id);
    await worker.db.execute(sql`INSERT INTO users (id, email, first_name, country)
                                VALUES (${id}::uuid, ${`subj-${id}@example.invalid`}, 'Synthetic', 'NG')`);
    return id;
  };
  /** A live group owned by `owner`, with members who joined `joinedMinutesAgo` ago. */
  const group = async (
    owner: string,
    members: { id: string; joinedMinutesAgo: number }[],
    joinRule: 'public' | 'ask' | 'invite' = 'public',
  ) => {
    const id = crypto.randomUUID();
    groups.push(id);
    await worker.db.execute(sql`
      INSERT INTO groups (id, owner_id, name, join_rule, status, guidelines_accepted_at)
      VALUES (${id}::uuid, ${owner}::uuid, 'Reading circle', ${joinRule}::group_join_rule_t,
              'active', now())`);
    await worker.db.execute(sql`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${id}::uuid, ${owner}::uuid, 'owner', 'active', now() - interval '1 day')`);
    for (const m of members) {
      await worker.db.execute(sql`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${id}::uuid, ${m.id}::uuid, 'member', 'active',
                now() - make_interval(mins => ${m.joinedMinutesAgo}))`);
    }
    return id;
  };
  /** A message in `groupId` by `sender`, `minutesAgo` ago. */
  const say = async (groupId: string, sender: string, body: string, minutesAgo: number) => {
    const id = crypto.randomUUID();
    await worker.db.execute(sql`
      INSERT INTO group_messages (group_id, id, created_at, sender_id, body)
      VALUES (${groupId}::uuid, ${id}::uuid, now() - make_interval(mins => ${minutesAgo}),
              ${sender}::uuid, ${body})`);
    return id;
  };
  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof ProblemError) return error.code;
      throw error;
    }
    return null;
  };
  const base = { include_messages: false, also_block: false, screenshot_media_ids: [] };
  const reportOf = async (publicRef: string) => {
    const [row] = await worker.db.execute<{
      id: string;
      reported: string | null;
      case_id: string | null;
    }>(sql`
      SELECT id::text AS id, reported_user_id::text AS reported, case_id::text AS case_id
        FROM reports WHERE public_ref = ${publicRef}`);
    return row!;
  };

  beforeAll(async () => {
    member = createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
    reports = createReports({
      store: postgresReportStore(member, { undoSeconds: () => 6 }),
      announce: async () => {},
      abuse: { evaluate: async () => ({ matches: [], blocked: false }) },
      logger: createLogger('error'),
    });
    const [v] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.42 6.43)')
      RETURNING id::text AS id`);
    venue = v!.id;
  });

  afterAll(async () => {
    await withSharedTablesLock(async () => {
      await worker.sql`DELETE FROM moderation_cases c USING reports r
                        WHERE c.source_table = 'reports' AND c.source_id = r.id
                          AND r.reporter_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM moderation_cases
                        WHERE kind = 'report' AND subject_user_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM reports WHERE reporter_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM meetups WHERE venue_id = ${venue}::uuid`;
      await worker.sql`DELETE FROM groups WHERE id = ANY(${groups}::uuid[])`;
      await worker.sql`DELETE FROM venues WHERE id = ${venue}::uuid`;
      await worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    });
    await member.close();
    await worker.close();
  });

  test('a group message: about its sender; the room frozen as the reporter saw it since joining, other members pseudonymised, no ids', async () => {
    const [owner, me, sender, other] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(owner, [
      { id: me, joinedMinutesAgo: 30 },
      { id: sender, joinedMinutesAgo: 60 },
      { id: other, joinedMinutesAgo: 60 },
    ]);
    await say(g, other, 'before I joined', 40);
    await say(g, other, 'hello all', 20);
    await say(g, me, 'hi', 15);
    const reported = await say(g, sender, 'send me money', 10);
    await say(g, other, 'after the report', 5);
    const filed = await reports.file(me, {
      ...base,
      subject_type: 'group_message',
      subject_id: reported,
      context: 'group_info',
      reason_key: 'money',
      include_messages: true,
    });
    const row = await reportOf(filed.public_ref);
    expect(row.reported).toBe(sender);
    const [evidence] = await worker.db.execute<{ kind: string; snapshot: unknown }>(sql`
      SELECT kind, snapshot FROM report_evidence WHERE report_id = ${row.id}::uuid`);
    expect(evidence!.kind).toBe('group_message_snapshot');
    const items = evidence!.snapshot as Record<string, unknown>[];
    expect(items.map((i) => [i.from, i.body])).toEqual([
      ['other_member', 'hello all'],
      ['reporter', 'hi'],
      ['reported', 'send me money'],
    ]);
    const text = JSON.stringify(evidence!.snapshot);
    for (const id of [g, me, sender, other, owner, reported]) expect(text).not.toContain(id);
    for (const item of items)
      expect(Object.keys(item).sort()).toEqual(['body', 'created_at', 'from', 'kind']);
    // One open report case about the sender.
    const [kase] = await worker.db.execute<{ subject: string; kind: string }>(sql`
      SELECT subject_user_id::text AS subject, kind::text AS kind FROM moderation_cases
       WHERE id = ${row.case_id}::uuid`);
    expect({ ...kase }).toEqual({ subject: sender, kind: 'report' });
  });

  test('a group message the caller could not see is the same 404: not a member, sent before they joined, deleted; their own is self', async () => {
    const [owner, me, sender, outsider] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(owner, [
      { id: me, joinedMinutesAgo: 30 },
      { id: sender, joinedMinutesAgo: 60 },
    ]);
    const old = await say(g, sender, 'long ago', 45);
    const fresh = await say(g, sender, 'just now', 5);
    const gone = await say(g, sender, 'deleted', 4);
    await worker.db.execute(sql`
      UPDATE group_messages SET deleted_at = now(), deleted_by = ${sender}::uuid
       WHERE id = ${gone}::uuid`);
    const mine = await say(g, me, 'my own', 3);
    const file = (who: string, id: string) =>
      refusal(() =>
        reports.file(who, {
          ...base,
          subject_type: 'group_message',
          subject_id: id,
          context: 'group_info',
          reason_key: 'harass',
        }),
      );
    expect(await file(outsider, fresh)).toBe('not_found');
    expect(await file(me, old)).toBe('not_found');
    expect(await file(me, gone)).toBe('not_found');
    expect(await file(me, crypto.randomUUID())).toBe('not_found');
    expect(await file(me, mine)).toBe('validation');
  });

  test('a date meet-up is about the other person; naming anyone else is the same 404 as an unknown meet-up', async () => {
    const [me, them, stranger] = [await person(), await person(), await person()];
    const [low, high] = me < them ? [me, them] : [them, me];
    const [conversation] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${low}::uuid, ${high}::uuid)
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${conversation!.id}::uuid, ${me}::uuid), (${conversation!.id}::uuid, ${them}::uuid)`);
    const [m] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
      VALUES ('date', 'Coffee', ${them}::uuid, ${conversation!.id}::uuid, ${venue}::uuid,
              now() - interval '2 hours', now() - interval '1 hour', 'accepted')
      RETURNING id::text AS id`);
    const file = (named?: string, subject = m!.id) =>
      reports.file(me, {
        ...base,
        subject_type: 'meetup',
        subject_id: subject,
        context: 'meetup_after',
        reason_key: 'offline',
        ...(named ? { reported_user_id: named } : {}),
      });
    expect((await reportOf((await file()).public_ref)).reported).toBe(them);
    expect((await reportOf((await file(them)).public_ref)).reported).toBe(them);
    expect(await refusal(() => file(stranger))).toBe('not_found');
    expect(await refusal(() => file(undefined, crypto.randomUUID()))).toBe('not_found');
  });

  test('a group meet-up is about its organiser, or a named participant; a non-participant named is the same 404', async () => {
    const [organiser, me, going, outsider] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(organiser, [
      { id: me, joinedMinutesAgo: 60 },
      { id: going, joinedMinutesAgo: 60 },
    ]);
    const [m] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at, status)
      VALUES ('group', 'Book swap', ${organiser}::uuid, ${g}::uuid, ${venue}::uuid,
              now() - interval '3 hours', now() - interval '1 hour', 'accepted')
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES
        (${m!.id}::uuid, ${me}::uuid, 'going'), (${m!.id}::uuid, ${going}::uuid, 'going')`);
    const file = (named?: string) =>
      reports.file(me, {
        ...base,
        subject_type: 'meetup',
        subject_id: m!.id,
        context: 'meetup_after',
        reason_key: 'offline',
        ...(named ? { reported_user_id: named } : {}),
      });
    expect((await reportOf((await file()).public_ref)).reported).toBe(organiser);
    expect((await reportOf((await file(going)).public_ref)).reported).toBe(going);
    expect(await refusal(() => file(outsider))).toBe('not_found');
  });

  test('a group: about no member; its reports share one open A18 review case; an invite-only group the caller is outside of is 404', async () => {
    const [owner, me, other, outsider] = [
      await person(),
      await person(),
      await person(),
      await person(),
    ];
    const g = await group(owner, [{ id: me, joinedMinutesAgo: 60 }]);
    const closed = await group(owner, [{ id: other, joinedMinutesAgo: 60 }], 'invite');
    const fileGroup = (who: string, id: string, named?: string) =>
      reports.file(who, {
        ...base,
        subject_type: 'group',
        subject_id: id,
        context: 'group_info',
        reason_key: 'other',
        ...(named ? { reported_user_id: named } : {}),
      });
    const first = await reportOf((await fileGroup(me, g)).public_ref);
    const second = await reportOf((await fileGroup(outsider, g)).public_ref);
    expect(first.reported).toBeNull();
    expect(second.case_id).toBe(first.case_id);
    const [kase] = await worker.db.execute<{
      kind: string;
      source_table: string;
      source_id: string;
      subject: string | null;
    }>(sql`
      SELECT kind::text AS kind, source_table, source_id::text AS source_id,
             subject_user_id::text AS subject
        FROM moderation_cases WHERE id = ${first.case_id}::uuid`);
    expect({ ...kase }).toEqual({
      kind: 'group_review',
      source_table: 'reports',
      source_id: first.id,
      subject: null,
    });
    // Decided (as A18's decide leaves it), the next report opens a fresh case.
    await worker.db.execute(sql`
      UPDATE moderation_cases SET status = 'decided', decided_at = now(), decision = 'remove_group'
       WHERE id = ${first.case_id}::uuid`);
    const later = await reportOf((await fileGroup(me, g)).public_ref);
    expect(later.case_id).not.toBe(first.case_id);
    expect(await refusal(() => fileGroup(outsider, closed))).toBe('not_found');
    expect(await refusal(() => fileGroup(me, g, owner))).toBe('not_found');
  });
});
