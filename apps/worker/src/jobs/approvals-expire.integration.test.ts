import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  APPROVAL_DECIDED_TYPE,
  APPROVAL_EXPIRE_ACTION,
  APPROVAL_TARGET,
  approvalsExpire,
  createApprovalsExpire,
  expiredTitle,
  expireApprovals,
} from './approvals-expire';
import { adminChannel, createAdminEvents } from '../realtime/admin-events';

/** The admin stream as a fake Redis sees it: every PUBLISH, in order. */
const CANARY = 'canary.member@example.com +447700900123';

const recordingEvents = (failFor: ReadonlySet<string> = new Set()) => {
  const published: { channel: string; message: Record<string, unknown> }[] = [];
  let closed = 0;
  const events = createAdminEvents({
    publish: (channel, message) => {
      const parsed = JSON.parse(message) as Record<string, unknown>;
      const id = (parsed.data as { approval_id: string }).approval_id;
      // P-1328: a canary in the message; the log line carries the label only.
      if (failFor.has(id)) return Promise.reject(new Error(`redis down ${CANARY}`));
      published.push({ channel, message: parsed });
      return Promise.resolve(1);
    },
    close: () => {
      closed += 1;
    },
  });
  return {
    events,
    published,
    closed: () => closed,
    ids: () =>
      published.map(({ message }) => (message.data as { approval_id: string }).approval_id),
  };
};

// approvals.expire as app_worker (MOD-01-WRK-01, TRX-119 (6)). Every run is limited to this
// file's own requests (`onlyIds`): the API suite shares the database in CI and keeps a request
// past its expiry on purpose (approvals.test.ts, rule 36). Audit rows stay (append-only); the
// requests, bell rows and admins are removed after.

describe('expiredTitle', () => {
  test('the decided-request title of TRX-116 for expired, pinned', () => {
    expect(expiredTitle('grant.create')).toBe('Request expired: Grant a role');
    expect(expiredTitle('role.permissions.set')).toBe(
      "Request expired: Change a role's permissions",
    );
  });

  test('an action with no label reads as its key, and the title stops at 120 characters', () => {
    expect(expiredTitle('module.thing.do')).toBe('Request expired: module.thing.do');
    const long = `x.${'y'.repeat(200)}`;
    expect([...expiredTitle(long)]).toHaveLength(120);
  });
});

describe.skipIf(!databaseTestsReady)('approvals.expire', () => {
  let worker: Database;
  const requester = crypto.randomUUID();
  const decider = crypto.randomUUID();
  const made: string[] = [];
  const cases: string[] = [];

  const admin = (id: string) => worker.sql`
    INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
    VALUES (${id}, ${`exp-${id}@example.com`}, 'Test Admin', 'Tester', 'active', 'not-a-real-hash')`;

  /** A request of this file, `hours` past (negative: before) its expiry. */
  const request = async (
    hoursPast: number,
    { status = 'pending', action = 'grant.create' }: { status?: string; action?: string } = {},
  ) => {
    const decided = ['approved', 'rejected', 'executed', 'failed'].includes(status);
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO admin_approvals (permission_key, action, target_type, target_id, reason,
                                   requested_by, requested_at, status, decided_by, decided_at,
                                   execution_error, expires_at)
      VALUES ('roles.manage', ${action}, 'admin_user', ${requester}, 'expiry test',
              ${requester}, now() - interval '80 hours', ${status}::approval_status_t,
              ${decided ? decider : null}::uuid, CASE WHEN ${decided} THEN now() END,
              ${status === 'failed' ? 'provider down' : null},
              now() - make_interval(secs => ${hoursPast * 3600}))
      RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  const statusOf = async (id: string) => {
    const [row] = await worker.sql<{ status: string; decided_by: string | null }[]>`
      SELECT status::text AS status, decided_by FROM admin_approvals WHERE id = ${id}`;
    return row;
  };

  // Plain arrays, so toEqual compares rows and not postgres.js's result metadata.
  const auditOf = async (id: string) => [
    ...(await worker.sql<
      {
        actor_kind: string;
        admin_id: string | null;
        permission_key: string | null;
        action: string;
        target_type: string;
        target_id: string;
        approval_id: string;
        before: unknown;
        after: unknown;
        chained: boolean;
      }[]
    >`
    SELECT actor_kind::text AS actor_kind, admin_id, permission_key, action, target_type,
           target_id, approval_id, before, after, chain_seq IS NOT NULL AS chained
      FROM admin_audit_log WHERE approval_id = ${id} ORDER BY chain_seq`),
  ];

  const bellOf = async (id: string) => [
    ...(await worker.sql<{ admin_id: string; type: string; title: string; link: string }[]>`
    SELECT admin_id, type, title, link FROM admin_notifications
     WHERE dedupe_key = ${`approval:${id}:expired`}`),
  ];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    await admin(requester);
    await admin(decider);
  });

  afterAll(async () => {
    await worker.sql`DELETE FROM moderation_cases WHERE id = ANY(${cases}::uuid[])`;
    await worker.sql`DELETE FROM admin_approvals WHERE id = ANY(${made}::uuid[])`;
    await worker.sql`DELETE FROM admin_users WHERE id = ANY(${[requester, decider]}::uuid[])`;
    await worker.close();
  });

  test('a pending request past its expiry: expired, one system audit row, the requester’s bell', async () => {
    const id = await request(1);
    const outcome = await expireApprovals(worker, { onlyIds: [id] });
    expect(outcome).toEqual({ expired: 1, batches: 1 });
    expect(await statusOf(id)).toEqual({ status: 'expired', decided_by: null });
    // The row the API's audit writer makes for approval.cancel, with no admin and no permission.
    expect(await auditOf(id)).toEqual([
      {
        actor_kind: 'system',
        admin_id: null,
        permission_key: null,
        action: APPROVAL_EXPIRE_ACTION,
        target_type: APPROVAL_TARGET,
        target_id: id,
        approval_id: id,
        before: { status: 'pending' },
        after: { status: 'expired' },
        chained: true,
      },
    ]);
    expect(await bellOf(id)).toEqual([
      {
        admin_id: requester,
        type: APPROVAL_DECIDED_TYPE,
        title: 'Request expired: Grant a role',
        link: `/access/approvals/${id}`,
      },
    ]);
  });

  test('P-0681: a case waiting for an expired ban stops waiting, stays claimed, and is audited once', async () => {
    const id = await request(1, { action: 'member.ban' });
    const notDue = await request(-1, { action: 'member.ban' });
    const caseFor = async (approvalId: string) => {
      const [row] = await worker.sql<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, source_table, source_id, status, sla_due_at,
                                      claimed_by, claimed_at, pending_approval_id)
        VALUES ('report', 'reports', uuid_v7(), 'claimed', now() + interval '24 hours',
                ${requester}, now(), ${approvalId})
        RETURNING id::text AS id`;
      cases.push(row!.id);
      return row!.id;
    };
    const waiting = await caseFor(id);
    const stillWaiting = await caseFor(notDue);
    expect(await expireApprovals(worker, { onlyIds: [id, notDue] })).toEqual({
      expired: 1,
      batches: 1,
    });
    const caseState = async (caseId: string) => {
      const [row] = await worker.sql<
        { status: string; claimed_by: string; pending: string | null }[]
      >`
        SELECT status::text AS status, claimed_by::text AS claimed_by,
               pending_approval_id::text AS pending
          FROM moderation_cases WHERE id = ${caseId}`;
      return { ...row! };
    };
    expect(await caseState(waiting)).toEqual({
      status: 'claimed',
      claimed_by: requester,
      pending: null,
    });
    expect(await caseState(stillWaiting)).toMatchObject({ pending: notDue });
    const closed = [
      ...(await worker.sql<
        { actor_kind: string; target_type: string; before: unknown; after: unknown }[]
      >`
        SELECT actor_kind::text AS actor_kind, target_type, before, after FROM admin_audit_log
         WHERE action = 'case.approval_closed' AND target_id = ${waiting}`),
    ];
    expect(closed).toEqual([
      {
        actor_kind: 'system',
        target_type: 'moderation_case',
        before: { pending_approval_id: id },
        after: { pending_approval_id: null, approval_status: 'expired' },
      },
    ]);
    const [none] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'case.approval_closed' AND target_id = ${stillWaiting}`;
    expect(none!.n).toBe(0);
    // A second run changes nothing: no second row.
    await expireApprovals(worker, { onlyIds: [id] });
    const [again] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'case.approval_closed' AND target_id = ${waiting}`;
    expect(again!.n).toBe(1);
  });

  test('left alone: a pending request not yet due, and decided requests past their expiry', async () => {
    const due = await request(-1);
    const approved = await request(5, { status: 'approved' });
    const rejected = await request(5, { status: 'rejected' });
    const cancelled = await request(5, { status: 'cancelled' });
    const outcome = await expireApprovals(worker, {
      onlyIds: [due, approved, rejected, cancelled],
    });
    expect(outcome).toEqual({ expired: 0, batches: 0 });
    expect((await statusOf(due))?.status).toBe('pending');
    expect((await statusOf(approved))?.status).toBe('approved');
    expect((await statusOf(rejected))?.status).toBe('rejected');
    expect((await statusOf(cancelled))?.status).toBe('cancelled');
    for (const id of [due, approved, rejected, cancelled]) {
      expect(await auditOf(id)).toEqual([]);
      expect(await bellOf(id)).toEqual([]);
    }
  });

  test('a second run changes nothing: no second audit row, no second bell row', async () => {
    const id = await request(2);
    await expireApprovals(worker, { onlyIds: [id] });
    expect(await expireApprovals(worker, { onlyIds: [id] })).toEqual({ expired: 0, batches: 0 });
    expect(await auditOf(id)).toHaveLength(1);
    expect(await bellOf(id)).toHaveLength(1);
  });

  test('batches: five due requests with a batch of two are closed in three transactions', async () => {
    const ids = [];
    for (const hours of [1, 2, 3, 4, 5]) ids.push(await request(hours));
    expect(await expireApprovals(worker, { batchSize: 2, onlyIds: ids })).toEqual({
      expired: 5,
      batches: 3,
    });
    for (const id of ids) expect((await statusOf(id))?.status).toBe('expired');
  });

  test('a request locked by a decision in progress is skipped, and closed by the next run', async () => {
    const locked = await request(1);
    const free = await request(1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const deciding = worker.sql.begin(async (tx) => {
      await tx`SELECT id FROM admin_approvals WHERE id = ${locked} FOR UPDATE`;
      lockTaken();
      await held;
    });
    await taken;
    try {
      expect(await expireApprovals(worker, { onlyIds: [locked, free] })).toEqual({
        expired: 1,
        batches: 1,
      });
      expect((await statusOf(locked))?.status).toBe('pending');
      expect((await statusOf(free))?.status).toBe('expired');
    } finally {
      release();
      await deciding;
    }
    expect(await expireApprovals(worker, { onlyIds: [locked] })).toEqual({
      expired: 1,
      batches: 1,
    });
    expect((await statusOf(locked))?.status).toBe('expired');
  });

  test('two workers at once: each request is closed once, with one audit row and one bell row', async () => {
    const ids = [];
    for (const hours of [1, 2, 3, 4, 5, 6]) ids.push(await request(hours));
    const [a, b] = await Promise.all([
      expireApprovals(worker, { batchSize: 2, onlyIds: ids }),
      expireApprovals(worker, { batchSize: 2, onlyIds: ids }),
    ]);
    expect((a?.expired ?? 0) + (b?.expired ?? 0)).toBe(6);
    for (const id of ids) {
      expect((await statusOf(id))?.status).toBe('expired');
      expect(await auditOf(id)).toHaveLength(1);
      expect(await bellOf(id)).toHaveLength(1);
    }
  });

  test('GAP-MOD01-30: one approval.decided stream event per expiry, to the requester, after the commit', async () => {
    const due = [await request(1), await request(2)];
    const notDue = await request(-1);
    const rejected = await request(3, { status: 'rejected' });
    const recorder = recordingEvents();
    expect(
      await expireApprovals(worker, {
        events: recorder.events,
        onlyIds: [...due, notDue, rejected],
      }),
    ).toEqual({ expired: 2, batches: 1 });
    expect(recorder.published).toHaveLength(2);
    for (const { channel, message } of recorder.published) {
      expect(channel).toBe(adminChannel(requester));
      // The shape a human decision sends (TRX-116): ids and the status, never the payload.
      expect(Object.keys(message).sort()).toEqual(['at', 'data', 'permission', 'type']);
      expect(message).toMatchObject({ type: 'approval.decided', permission: null });
      expect(Object.keys(message.data as object).sort()).toEqual(['approval_id', 'status']);
      expect((message.data as { status: string }).status).toBe('expired');
      // Published once the row is expired, so a tab that refetches reads the new status.
      const id = (message.data as { approval_id: string }).approval_id;
      expect((await statusOf(id))?.status).toBe('expired');
    }
    expect(recorder.ids().sort()).toEqual([...due].sort());
  });

  test('GAP-MOD01-30: a run that expires nothing publishes nothing, nor does a second run', async () => {
    const id = await request(1);
    const notDue = await request(-2);
    const first = recordingEvents();
    await expireApprovals(worker, { events: first.events, onlyIds: [id] });
    expect(first.ids()).toEqual([id]);
    const again = recordingEvents();
    expect(await expireApprovals(worker, { events: again.events, onlyIds: [id, notDue] })).toEqual({
      expired: 0,
      batches: 0,
    });
    expect(again.published).toEqual([]);
  });

  test('GAP-MOD01-30: two workers at once publish each expiry once between them', async () => {
    const ids = [];
    for (const hours of [1, 2, 3, 4, 5, 6]) ids.push(await request(hours));
    const a = recordingEvents();
    const b = recordingEvents();
    await Promise.all([
      expireApprovals(worker, { batchSize: 2, events: a.events, onlyIds: ids }),
      expireApprovals(worker, { batchSize: 2, events: b.events, onlyIds: ids }),
    ]);
    // Statuses first: a miss then says whether a request was left pending or closed unannounced.
    const statuses = await Promise.all(ids.map(async (id) => (await statusOf(id))?.status));
    expect(statuses).toEqual(ids.map(() => 'expired'));
    expect([...a.ids(), ...b.ids()].sort()).toEqual([...ids].sort());
  });

  test('P-0367: a short batch does not end the run; a request freed meanwhile is still closed', async () => {
    // A decision holds one request while the run's first batch claims the other, so that batch is
    // short; the decision then rolls back, leaving its request pending. A run that stopped on a
    // short batch would leave it (as in the two-worker race); this one claims it next.
    const held = await request(2);
    const free = await request(1);
    let release!: () => void;
    const releasing = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lockTaken!: () => void;
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const deciding = worker.sql
      .begin(async (tx) => {
        await tx`SELECT id FROM admin_approvals WHERE id = ${held} FOR UPDATE`;
        lockTaken();
        await releasing;
        throw new Error('decision rolled back');
      })
      .catch(() => undefined);
    await taken;
    const published: string[] = [];
    const events = createAdminEvents({
      publish: async (_channel, message) => {
        const id = (JSON.parse(message) as { data: { approval_id: string } }).data.approval_id;
        published.push(id);
        // After the first batch's commit: the decision rolls back before the next batch.
        if (id === free) {
          release();
          await deciding;
        }
        return 1;
      },
      close: () => {},
    });
    expect(await expireApprovals(worker, { batchSize: 2, events, onlyIds: [held, free] })).toEqual({
      expired: 2,
      batches: 2,
    });
    expect(published).toEqual([free, held]);
    expect((await statusOf(held))?.status).toBe('expired');
  });

  test('GAP-MOD01-30: a failed publish is logged with the id and undoes nothing', async () => {
    const lost = await request(1);
    const sent = await request(2);
    const recorder = recordingEvents(new Set([lost]));
    const logger = recordingLogger();
    expect(
      await expireApprovals(worker, { events: recorder.events, logger, onlyIds: [lost, sent] }),
    ).toEqual({ expired: 2, batches: 1 });
    expect(recorder.ids()).toEqual([sent]);
    expect((await statusOf(lost))?.status).toBe('expired');
    expect(await bellOf(lost)).toHaveLength(1);
    const warning = logger.lines.find((entry) => entry.message === 'approval event not sent');
    // P-1328: the error's label, never its message.
    expect(warning?.fields).toEqual({ approval_id: lost, error: 'Error' });
    expect(JSON.stringify(logger.lines)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(logger.lines)).not.toContain('447700900123');
  });

  test('the handler opens the stream connection per run and closes it, even when aborted', async () => {
    const recorder = recordingEvents();
    const job = createApprovalsExpire({ events: () => recorder.events });
    const controller = new AbortController();
    controller.abort();
    await job.handle(
      {},
      { database: worker, logger: recordingLogger(), signal: controller.signal },
    );
    expect(recorder.published).toEqual([]);
    expect(recorder.closed()).toBe(1);
    const none = createApprovalsExpire({ events: () => null });
    await none.handle(
      {},
      { database: worker, logger: recordingLogger(), signal: controller.signal },
    );
  });

  test('an action with no label: the bell title reads its key', async () => {
    const id = await request(1, { action: 'module.thing.do' });
    await expireApprovals(worker, { onlyIds: [id] });
    expect((await bellOf(id))[0]?.title).toBe('Request expired: module.thing.do');
  });

  test('the handler stops before any work once its signal is aborted, and logs the count', async () => {
    const logger = recordingLogger();
    const controller = new AbortController();
    controller.abort();
    await approvalsExpire.handle({}, { database: worker, logger, signal: controller.signal });
    const line = logger.lines.find((entry) => entry.message === 'approvals expired');
    expect(line?.fields).toEqual({ expired: 0, batches: 0 });
  });
});
