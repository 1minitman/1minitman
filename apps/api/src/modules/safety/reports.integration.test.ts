import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import postgres from 'postgres';
import type { MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createPolicyStore,
  createRedisRateLimiter,
  postgresPolicySource,
} from '../../platform/rate-limit';
import type { AbuseCheck } from './application/abuse-rules';
import { createReports, type Reports } from './application/reports';
import { postgresReportStore } from './infrastructure/report-store';
import { mountReportRoutes } from './http/report-routes';

// MOD-09-API-04 (P-0486) on PostgreSQL: the report service with the real store, as the member
// API's login. MOD-09 rules 1, 2, 3, 5, 7 and 8, screenshots and the caller's own list. The block
// of rule 7 is P-0484's `blockMember`; here a recording function stands in for it, called with the
// report's own transaction. Members are made and deleted by the worker's login.

const urls = {
  member: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  // P-1069: the route race sets `reports.user` as the owner and counts in Redis.
  owner: process.env.DATABASE_MIGRATION_URL,
  redis: process.env.REDIS_URL,
};
const ready = Boolean(urls.member && urls.worker);
const routeReady = ready && Boolean(urls.owner && urls.redis);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !routeReady) {
  throw new Error(
    'Report tests need DATABASE_URL, WORKER_DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

describe.skipIf(!ready)('MOD-09-API-04: reports on PostgreSQL', () => {
  let member: Database;
  let worker: Database;
  let reports: Reports;
  const evaluated: AbuseCheck[] = [];
  const announced: { id: string; reason: string; actorId: string }[] = [];
  const users: string[] = [];

  const person = async () => {
    const id = crypto.randomUUID();
    users.push(id);
    await worker.db.execute(sql`INSERT INTO users (id, email, first_name, country)
                                VALUES (${id}::uuid, ${`rep-${id}@example.invalid`}, 'Synthetic', 'NG')`);
    return id;
  };

  const chat = async (a: string, b: string, bodies: string[] = ['hello']) => {
    // One live thread per pair with user_a < user_b; a `match` thread needs a match row, so these
    // are Direct Spec threads.
    const id = crypto.randomUUID();
    const [low, high] = a < b ? [a, b] : [b, a];
    const messageIds: string[] = [];
    await worker.db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO conversations (id, kind, user_a, user_b)
                           VALUES (${id}::uuid, 'direct_spec', ${low}::uuid, ${high}::uuid)`);
      await tx.execute(sql`INSERT INTO conversation_participants (conversation_id, user_id)
                           VALUES (${id}::uuid, ${a}::uuid), (${id}::uuid, ${b}::uuid)`);
      for (const [i, body] of bodies.entries()) {
        const messageId = crypto.randomUUID();
        messageIds.push(messageId);
        await tx.execute(sql`INSERT INTO messages (conversation_id, id, created_at, sender_id, body)
                             VALUES (${id}::uuid, ${messageId}::uuid,
                                     now() - make_interval(mins => ${bodies.length - i}), ${b}::uuid, ${body})`);
      }
    });
    return { id, messageIds };
  };

  const one = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) =>
    (await worker.db.execute<T>(query))[0];

  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof ProblemError) return error.code;
      throw error;
    }
    return null;
  };

  const base = {
    context: 'chat_actions' as const,
    include_messages: true,
    also_block: false,
    screenshot_media_ids: [],
  };

  beforeAll(() => {
    member = createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
    reports = createReports({
      store: postgresReportStore(member, { undoSeconds: () => 6 }),
      announce: async (conversation, reason, actorId) => {
        announced.push({ id: conversation.id, reason, actorId });
      },
      abuse: {
        evaluate: async (check) => {
          evaluated.push(check);
          return { matches: [], blocked: false };
        },
      },
      logger: createLogger('error'),
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(async () => {
      // The cases these reports opened (no foreign key to the report), then the reports: a report
      // about a person keeps the person (`reports` CHECK, GAP-MOD09-39), then the members.
      await worker.sql`DELETE FROM moderation_cases
                          WHERE kind = 'report' AND subject_user_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM reports
                          WHERE reporter_id = ANY(${users}::uuid[]) OR reported_user_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }, urls.worker);
    await member.close();
    await worker.close();
  }, 120_000);

  test('rule 2 and rule 5: severity and due time from the reason; one open case per reported member', async () => {
    const [a, b, target] = [await person(), await person(), await person()];
    const first = await reports.file(a, {
      ...base,
      subject_type: 'user',
      reported_user_id: target,
      reason_key: 'fake',
    });
    expect(first.status).toBe('open');
    expect(first.public_ref).toMatch(/^R-[1-9][0-9]*$/);
    await reports.file(b, {
      ...base,
      subject_type: 'user',
      reported_user_id: target,
      reason_key: 'harass',
    });
    const rows = await worker.db.execute<{
      severity: number;
      minutes: number;
      case_id: string;
    }>(sql`
      SELECT severity, round(extract(epoch FROM sla_due_at - created_at) / 60)::int AS minutes,
             case_id::text FROM reports WHERE reported_user_id = ${target}::uuid ORDER BY created_at`);
    expect(rows.map((r) => [r.severity, r.minutes])).toEqual([
      [3, 1440],
      [5, 60],
    ]);
    expect(new Set(rows.map((r) => r.case_id)).size).toBe(1);
    const kase = await one<{
      kind: string;
      priority: number;
      minutes: number;
      country: string;
      status: string;
    }>(sql`
      SELECT kind::text, priority, status::text, country::text,
             round(extract(epoch FROM sla_due_at - created_at) / 60)::int AS minutes
        FROM moderation_cases WHERE id = ${rows[0]!.case_id}::uuid`);
    // Joined: the higher priority and the earlier due time.
    expect(kase).toMatchObject({ kind: 'report', priority: 5, status: 'queued', country: 'NG' });
    expect(kase!.minutes).toBeLessThanOrEqual(61);
  });

  test('rule 1: a member who blocked the caller is unknown to them; one the caller blocked can be reported', async () => {
    const [me, blocker, blockedByMe] = [await person(), await person(), await person()];
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocker}::uuid, ${me}::uuid, 'chat_actions'), (${me}::uuid, ${blockedByMe}::uuid, 'chat_actions')`);
    const unknown = crypto.randomUUID();
    for (const target of [blocker, unknown]) {
      expect(
        await refusal(() =>
          reports.file(me, {
            ...base,
            subject_type: 'user',
            reported_user_id: target,
            reason_key: 'harass',
          }),
        ),
      ).toBe('not_found');
    }
    expect(
      (
        await reports.file(me, {
          ...base,
          subject_type: 'user',
          reported_user_id: blockedByMe,
          reason_key: 'harass',
        })
      ).status,
    ).toBe('open');
    const count = await one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM reports WHERE reporter_id = ${me}::uuid`,
    );
    expect(count!.n).toBe(1);
  });

  test('rule 1: the reported member is never told: no notice, no inbox item, no frame, and the answer names nobody', async () => {
    const [me, them, other] = [await person(), await person(), await person()];
    const { id: conversation } = await chat(me, them, ['one']);
    const told = async (user: string) =>
      one<{ notices: number; inbox: number }>(sql`
        SELECT (SELECT count(*)::int FROM notifications WHERE user_id = ${user}::uuid) AS notices,
               (SELECT count(*)::int FROM inbox_items WHERE user_id = ${user}::uuid) AS inbox`);
    const before = await told(them);
    const announcedBefore = announced.length;
    const answer = await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'harass',
    });
    // A report of a member with no conversation answers in the same shape.
    const plain = await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: other,
      reason_key: 'harass',
    });
    expect(await told(them)).toEqual(before);
    // Without also_block nothing is announced to the conversation the two share.
    expect(announced.slice(announcedBefore).filter((a) => a.id === conversation)).toEqual([]);
    expect(Object.keys(answer).sort()).toEqual(Object.keys(plain).sort());
    expect(JSON.stringify(answer)).not.toContain(them);
    expect(JSON.stringify(plain)).not.toContain(other);
  });

  test('rule 6: nobody reports themselves', async () => {
    const me = await person();
    expect(
      await refusal(() =>
        reports.file(me, {
          ...base,
          subject_type: 'user',
          reported_user_id: me,
          reason_key: 'harass',
        }),
      ),
    ).toBe('validation');
  });

  test('rule 3: a chat report freezes the pair’s messages; without a conversation it asks for none', async () => {
    const [me, them, stranger] = [await person(), await person(), await person()];
    await chat(me, them, ['one', 'two']);
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'harass',
    });
    const evidence = await one<{ kind: string; n: number }>(sql`
      SELECT e.kind, jsonb_array_length(e.snapshot) AS n FROM report_evidence e
        JOIN reports r ON r.id = e.report_id WHERE r.reporter_id = ${me}::uuid`);
    expect(evidence).toEqual({ kind: 'message_snapshot', n: 2 });
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: stranger,
      reason_key: 'harass',
    });
    const asked = await one<{ include_messages: boolean; evidence: number }>(sql`
      SELECT r.include_messages, (SELECT count(*)::int FROM report_evidence e WHERE e.report_id = r.id) AS evidence
        FROM reports r WHERE r.reporter_id = ${me}::uuid AND r.reported_user_id = ${stranger}::uuid`);
    expect(asked).toEqual({ include_messages: false, evidence: 0 });
  });

  test('rule 3: a message in a conversation the caller hid can still be reported, and is frozen', async () => {
    const [me, them] = [await person(), await person()];
    const c = await chat(me, them, ['send money']);
    await worker.db.execute(sql`UPDATE conversation_participants SET hidden_at = now()
                                 WHERE conversation_id = ${c.id}::uuid AND user_id = ${me}::uuid`);
    await reports.file(me, {
      ...base,
      subject_type: 'message',
      subject_id: c.messageIds[0],
      reason_key: 'money',
    });
    const frozen = await one<{ reported: string; bodies: string[] }>(sql`
      SELECT r.reported_user_id::text AS reported,
             ARRAY(SELECT x ->> 'body' FROM jsonb_array_elements(e.snapshot) x) AS bodies
        FROM reports r JOIN report_evidence e ON e.report_id = r.id WHERE r.reporter_id = ${me}::uuid`);
    expect(frozen).toEqual({ reported: them, bodies: ['send money'] });
  });

  test('rule 3: a call report freezes its time and duration only', async () => {
    const [me, them] = [await person(), await person()];
    const c = await chat(me, them, []);
    const callId = crypto.randomUUID();
    await worker.db.execute(sql`
      INSERT INTO calls (id, conversation_id, caller_id, callee_id, kind, daily_room_name, status, duration_s)
      VALUES (${callId}::uuid, ${c.id}::uuid, ${them}::uuid, ${me}::uuid, 'audio', ${`room-${callId}`}, 'ended', 42)`);
    await reports.file(me, {
      ...base,
      context: 'call',
      subject_type: 'call',
      subject_id: callId,
      reason_key: 'harass',
      include_messages: false,
    });
    const snap = await one<{ snapshot: Record<string, unknown> }>(sql`
      SELECT e.snapshot FROM report_evidence e JOIN reports r ON r.id = e.report_id
       WHERE r.reporter_id = ${me}::uuid AND e.kind = 'call_metadata'`);
    expect(Object.keys(snap!.snapshot).sort()).toEqual([
      'answered_at',
      'duration_s',
      'ended_at',
      'started_at',
    ]);
    expect(snap!.snapshot.duration_s).toBe(42);
  });

  test('rule 7: also_block files the report and blocks the member in one transaction', async () => {
    const [me, them] = [await person(), await person()];
    const c = await chat(me, them, ['hi']);
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'harass',
      also_block: true,
    });
    const row = await one<{
      also_blocked: boolean;
      surface: string;
      hidden: number;
      state: string;
    }>(sql`
      SELECT r.also_blocked, b.surface,
             (SELECT count(*)::int FROM conversation_participants p
               WHERE p.conversation_id = ${c.id}::uuid AND p.hidden_at IS NOT NULL) AS hidden,
             (SELECT state::text FROM conversations WHERE id = ${c.id}::uuid) AS state
        FROM reports r JOIN blocks b ON b.blocker_id = r.reporter_id AND b.blocked_id = r.reported_user_id
       WHERE r.reporter_id = ${me}::uuid`);
    // Inside the undo window the pair is hidden and the chat stays open (TRX-004): nothing to announce.
    expect(row).toEqual({ also_blocked: true, surface: 'report', hidden: 2, state: 'open' });
    expect(announced.filter((a) => a.actorId === me)).toEqual([]);
  });

  test('rule 1: a deleted member is unknown; with also_block nothing is filed or blocked', async () => {
    const me = await person();
    const gone = await person();
    await worker.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${gone}::uuid`);
    // A deleted member is unknown before anything is written: no report, no block.
    expect(
      await refusal(() =>
        reports.file(me, {
          ...base,
          subject_type: 'user',
          reported_user_id: gone,
          reason_key: 'harass',
          also_block: true,
        }),
      ),
    ).toBe('not_found');
    const count = await one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM reports WHERE reporter_id = ${me}::uuid`,
    );
    expect(count!.n).toBe(0);
  });

  test('rule 8: a money report writes the trust signal and is counted once per reporter', async () => {
    const [me, them] = [await person(), await person()];
    for (let i = 0; i < 2; i += 1) {
      await reports.file(me, {
        ...base,
        subject_type: 'user',
        reported_user_id: them,
        reason_key: 'money',
        include_messages: false,
      });
    }
    const signals = await one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM trust_signals WHERE user_id = ${them}::uuid AND signal = 'money_report'`);
    expect(signals!.n).toBe(2);
    expect(evaluated.filter((c) => c.userId === them).map((c) => c.surface)).toEqual(['report']);
  });

  test('screenshots: the caller’s own ready evidence upload is attached', async () => {
    const [me, them] = [await person(), await person()];
    const media = crypto.randomUUID();
    await worker.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${media}::uuid, ${me}::uuid, 'evidence', ${`test/${media}`}, 'image/png', 10, 'active')`);
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'harass',
      screenshot_media_ids: [media],
    });
    const row = await one<{ kind: string; media_id: string }>(sql`
      SELECT e.kind, e.media_id::text FROM report_evidence e JOIN reports r ON r.id = e.report_id
       WHERE r.reporter_id = ${me}::uuid AND e.kind = 'screenshot'`);
    expect(row).toEqual({ kind: 'screenshot', media_id: media });
  });

  /** Reports filed by `who` (to prove a refused report wrote nothing). */
  const filedBy = async (who: string) =>
    (await one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM reports WHERE reporter_id = ${who}::uuid`,
    ))!.n;

  test('a message: a member outside the conversation gets the same not_found as an unknown id; a participant files (P-1020)', async () => {
    const [me, them, outsider] = [await person(), await person(), await person()];
    const c = await chat(me, them, ['send money']);
    const file = (who: string, id: string) =>
      reports.file(who, {
        ...base,
        subject_type: 'message',
        subject_id: id,
        reason_key: 'money',
      });
    expect(await refusal(() => file(outsider, c.messageIds[0]!))).toBe('not_found');
    expect(await refusal(() => file(outsider, crypto.randomUUID()))).toBe('not_found');
    expect(await filedBy(outsider)).toBe(0);
    // Control: the participant's report of the same message is filed, about its sender.
    expect((await file(me, c.messageIds[0]!)).status).toBe('open');
    const row = await one<{ reported: string }>(sql`
      SELECT reported_user_id::text AS reported FROM reports WHERE reporter_id = ${me}::uuid`);
    expect(row!.reported).toBe(them);
  });

  test('a dm_request: a member who is neither sender nor recipient gets the same not_found as an unknown id; the recipient files (P-1020)', async () => {
    const [sender, recipient, outsider] = [await person(), await person(), await person()];
    const c = await chat(recipient, sender, []);
    const [request] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, expires_at)
      VALUES (${c.id}::uuid, ${sender}::uuid, ${recipient}::uuid, 'direct_spec', 'hello there',
              now() + interval '7 days')
      RETURNING id::text AS id`);
    const file = (who: string, id: string) =>
      reports.file(who, {
        ...base,
        context: 'dm_thread',
        subject_type: 'dm_request',
        subject_id: id,
        reason_key: 'harass',
        include_messages: false,
      });
    expect(await refusal(() => file(outsider, request!.id))).toBe('not_found');
    expect(await refusal(() => file(outsider, crypto.randomUUID()))).toBe('not_found');
    expect(await filedBy(outsider)).toBe(0);
    // Control: the recipient's report of the same request is filed, about the sender.
    expect((await file(recipient, request!.id)).status).toBe('open');
    const row = await one<{ reported: string }>(sql`
      SELECT reported_user_id::text AS reported FROM reports WHERE reporter_id = ${recipient}::uuid`);
    expect(row!.reported).toBe(sender);
  });

  test('a call: a member who is neither caller nor callee gets the same not_found as an unknown id; the callee files (P-1020)', async () => {
    const [me, them, outsider] = [await person(), await person(), await person()];
    const c = await chat(me, them, []);
    const callId = crypto.randomUUID();
    await worker.db.execute(sql`
      INSERT INTO calls (id, conversation_id, caller_id, callee_id, kind, daily_room_name, status, duration_s)
      VALUES (${callId}::uuid, ${c.id}::uuid, ${them}::uuid, ${me}::uuid, 'audio', ${`room-${callId}`}, 'ended', 42)`);
    const file = (who: string, id: string) =>
      reports.file(who, {
        ...base,
        context: 'call',
        subject_type: 'call',
        subject_id: id,
        reason_key: 'harass',
        include_messages: false,
      });
    expect(await refusal(() => file(outsider, callId))).toBe('not_found');
    expect(await refusal(() => file(outsider, crypto.randomUUID()))).toBe('not_found');
    expect(await filedBy(outsider)).toBe(0);
    // Control: the callee's report of the same call is filed, about the caller.
    expect((await file(me, callId)).status).toBe('open');
    const row = await one<{ reported: string }>(sql`
      SELECT reported_user_id::text AS reported FROM reports WHERE reporter_id = ${me}::uuid`);
    expect(row!.reported).toBe(them);
  });

  test('media: a member the owner has blocked gets the same not_found as an unknown id for the owner’s active photo; an unrelated member files (P-1020)', async () => {
    const [owner, blocked, unrelated] = [await person(), await person(), await person()];
    const photo = crypto.randomUUID();
    await worker.db.execute(sql`
      INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${photo}::uuid, ${owner}::uuid, 'photo', ${`test/${photo}`}, 'image/jpeg', 10, 'active',
              'match', 'approved')`);
    // A shown profile with the photo on it, so other members can see (and report) it under RLS.
    await worker.db.execute(sql`
      UPDATE users SET status = 'active', onboarding_step = 10 WHERE id = ${owner}::uuid`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${owner}::uuid, 'Synthetic', DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    await worker.db.execute(sql`
      INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
      VALUES (${owner}::uuid, ${photo}::uuid, 'photo', 1, true)`);
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${owner}::uuid, ${blocked}::uuid, 'spec_profile')`);
    const file = (who: string, id: string) =>
      reports.file(who, {
        ...base,
        context: 'spec_profile',
        subject_type: 'media',
        subject_id: id,
        reason_key: 'photos',
        include_messages: false,
      });
    expect(await refusal(() => file(blocked, photo))).toBe('not_found');
    expect(await refusal(() => file(blocked, crypto.randomUUID()))).toBe('not_found');
    expect(await filedBy(blocked)).toBe(0);
    // Control: an unrelated member's report of the same photo is filed, about its owner.
    expect((await file(unrelated, photo)).status).toBe('open');
    const row = await one<{ reported: string }>(sql`
      SELECT reported_user_id::text AS reported FROM reports WHERE reporter_id = ${unrelated}::uuid`);
    expect(row!.reported).toBe(owner);
  });

  test('the own-reports list: newest first, the caller’s only, never the reported member', async () => {
    const [me, other, them] = [await person(), await person(), await person()];
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'fake',
      include_messages: false,
    });
    await reports.file(me, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'harass',
      include_messages: false,
    });
    await reports.file(other, {
      ...base,
      subject_type: 'user',
      reported_user_id: them,
      reason_key: 'photos',
      include_messages: false,
    });
    const page = await reports.listMine(me, { limit: 1 });
    expect(page.items.map((i) => i.reason_key)).toEqual(['harass']);
    expect(page.has_more).toBe(true);
    const next = await reports.listMine(me, { limit: 5, cursor: page.next_cursor! });
    expect(next.items.map((i) => i.reason_key)).toEqual(['fake']);
    expect(JSON.stringify([page, next])).not.toContain(them);
    expect(Object.keys(page.items[0]!).sort()).toEqual([
      'created_at',
      'public_ref',
      'reason_key',
      'reason_label_key',
      'resolved_at',
      'status',
    ]);
  });
  // P-1069 (TRX-845; P-1068 survey): `POST /v1/reports` counts against `reports.user` with the
  // Redis limiter, one Lua script per hit (redis-rate-limiter.ts). N reports sent at once by one
  // member with the cap set low: exactly the cap is filed, the rest are 429, and the reports table
  // holds the cap. The policy row is a fixture set as the owner under an advisory lock and put back
  // as it was, as support-rate-limits.integration.test.ts does.
  describe.skipIf(!routeReady)('the report route under a race', () => {
    const POLICY = 'reports.user';
    const CAP = 3;
    const SENT = 8;

    const withReportPolicy = async <T>(max: number, run: () => Promise<T>): Promise<T> => {
      const owner = postgres(urls.owner!, { max: 1, onnotice: () => {} });
      const locker = postgres(urls.owner!, { max: 1, onnotice: () => {} });
      try {
        await locker`SELECT pg_advisory_lock(hashtextextended(${`test-rate-limit:${POLICY}`}, 0))`;
        const held = await owner<{ row: string }[]>`
          SELECT row_to_json(p)::text AS row FROM rate_limit_policies p WHERE key = ${POLICY}`;
        try {
          await owner`DELETE FROM rate_limit_policies WHERE key = ${POLICY}`;
          await owner`
            INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, algorithm,
                                             applies_to, description)
            VALUES (${POLICY}, 'account', ${max}, 86400, 'fixed_window', 'POST /v1/reports',
                    'Test fixture (P-1069)')`;
          return await run();
        } finally {
          await owner`DELETE FROM rate_limit_policies WHERE key = ${POLICY}`;
          for (const { row } of held) {
            await owner`
              INSERT INTO rate_limit_policies
              SELECT * FROM json_populate_record(NULL::rate_limit_policies, ${row}::text::json)`;
          }
        }
      } finally {
        await locker`SELECT pg_advisory_unlock_all()`;
        await Promise.all([locker.end(), owner.end()]);
      }
    };

    test('N reports sent at once by one member with reports.user set low: exactly the cap is filed, the rest are 429 (P-1069)', async () => {
      const reporter = await person();
      const targets = await Promise.all(Array.from({ length: SENT }, () => person()));
      const redis = new RedisClient(urls.redis!);
      try {
        await withReportPolicy(CAP, async () => {
          const policies = createPolicyStore(postgresPolicySource(member));
          await policies.reload();
          const guards: MemberGuards = {
            requireMember: () =>
              createMiddleware<AppEnv>(async (c, next) => {
                c.set('member', { memberId: reporter, sessionId: 's', clientKind: 'app' });
                await next();
              }),
            requireRecentAuth: () => createMiddleware<AppEnv>((_c, next) => next()),
          };
          const app = createRouter().basePath('/v1');
          app.use('*', requestContext(createLogger('error')));
          app.onError(errorHandler);
          mountReportRoutes(app, {
            guards,
            rateLimits: { policies, limiter: createRedisRateLimiter(redis, 2000) },
            idempotency: createMemoryIdempotencyStore(),
            reports,
          });
          const statuses = await Promise.all(
            targets.map(async (target) => {
              const res = await app.request('/v1/reports', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...base,
                  subject_type: 'user',
                  reported_user_id: target,
                  reason_key: 'fake',
                  include_messages: false,
                }),
              });
              return res.status;
            }),
          );
          const filed = await one<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM reports WHERE reporter_id = ${reporter}::uuid`,
          );
          expect({
            created: statuses.filter((code) => code === 201).length,
            limited: statuses.filter((code) => code === 429).length,
            filed: filed!.n,
          }).toEqual({ created: CAP, limited: SENT - CAP, filed: CAP });
        });
      } finally {
        await redis.send('DEL', [`rl:${POLICY}:${reporter}`, `lock:${POLICY}:${reporter}`]);
        redis.close();
      }
    });
  });
});
