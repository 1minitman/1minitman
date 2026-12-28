import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import {
  HELD_RATE_LIMIT,
  MESSAGE_BODY_MAX,
  partMarker,
  PLACEHOLDER,
  sqlOpeners,
  TICKET_PRIORITY_URGENT,
  type Openers,
} from '../contact/routing';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { uuidList } from '../web-uploads/storage';
import { createContactRoute, routeSubmissions } from './contact-route';

// contact.route_submissions as app_worker (P-0640; TRX-424; plan rules 16, 17; TRX-064;
// coordinator rulings, 16 Dec 2026): a support submission's web_form ticket, a safety report's
// safety ticket and urgent case, an anonymous report's case, held reports, a second run, a failed
// opener and the kinds that stay new. Every run is scoped to this file's submissions (`onlyIds`),
// since the API suites add submissions to the same database.

describe.skipIf(!databaseTestsReady)('contact.route_submissions', () => {
  let worker: Database;
  const made: string[] = [];
  /** `priority` DEFAULT of `support_tickets` and `moderation_cases` (0001), read from the catalogue. */
  const defaults = { ticket: 0, safetyCase: 0 };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const rows = await worker.sql<{ table_name: string; value: number }[]>`
      SELECT table_name::text, column_default::int AS value FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'priority'
         AND table_name IN ('support_tickets', 'moderation_cases')`;
    for (const row of rows) {
      if (row.table_name === 'support_tickets') defaults.ticket = row.value;
      else defaults.safetyCase = row.value;
    }
  });
  afterAll(async () => {
    const ids = uuidList(made);
    // P-0764: the privacy requests the data requests opened (the link is ON DELETE SET NULL).
    await worker.sql`DELETE FROM privacy_requests WHERE contact_submission_id = ANY (${ids}::uuid[])`;
    await worker.sql`
      DELETE FROM moderation_cases
       WHERE kind = 'safety_escalation' AND source_table = 'contact_submissions'
         AND source_id = ANY (${ids}::uuid[])`;
    const tickets = await worker.sql<{ id: string }[]>`
      SELECT ticket_id::text AS id FROM contact_submissions
       WHERE id = ANY (${ids}::uuid[]) AND ticket_id IS NOT NULL`;
    await worker.sql`DELETE FROM contact_submissions WHERE id = ANY (${ids}::uuid[])`;
    // Messages go with their ticket (ON DELETE CASCADE).
    await worker.sql`
      DELETE FROM support_tickets WHERE id = ANY (${uuidList(tickets.map((t) => t.id))}::uuid[])`;
    await worker.close();
  });

  interface Spec {
    kind?: string;
    email?: string | null;
    category?: string;
    message?: string;
    topic?: string;
    routedTo?: string;
  }

  /** A submission as the API stores it; the trigger sets a report's reference, priority and SLA. */
  const submission = async (spec: Spec = {}) => {
    const kind = spec.kind ?? 'support';
    const email =
      spec.email === undefined ? `p0640-${crypto.randomUUID()}@example.invalid` : spec.email;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO contact_submissions (kind, name, email, topic, message, safety_category,
                                       routed_to, retention_until)
      VALUES (${kind}::contact_kind_t, ${kind === 'safety' ? null : 'Synthetic'},
              ${email}::citext, ${spec.topic ?? null}, ${spec.message ?? 'Synthetic message'},
              ${kind === 'safety' ? (spec.category ?? 'harassment') : null}::web_safety_category_t,
              ${spec.routedTo ?? null}, now() + interval '30 days')
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };

  const run = (ids: string[], openers?: Openers) =>
    routeSubmissions(worker, { onlyIds: ids, ...(openers ? { openers } : {}) });

  const state = async (id: string) => {
    const [row] = await worker.sql<
      { status: string; routed_to: string | null; ticket_id: string | null; sla_due_at: string }[]
    >`
      SELECT status, routed_to, ticket_id::text AS ticket_id, sla_due_at::text AS sla_due_at
        FROM contact_submissions WHERE id = ${id}::uuid`;
    return row!;
  };
  const ticketOf = async (ticketId: string) => {
    const [ticket] = await worker.sql<
      {
        user_id: string | null;
        contact_email: string | null;
        channel: string;
        subject: string | null;
        status: string;
        priority: number;
        due_set: boolean;
      }[]
    >`
      SELECT user_id::text AS user_id, contact_email::text AS contact_email,
             channel::text AS channel, subject, status::text AS status, priority,
             reply_due_at IS NOT NULL AS due_set
        FROM support_tickets WHERE id = ${ticketId}::uuid`;
    const messages = await worker.sql<
      {
        author_kind: string;
        author_user_id: string | null;
        author_admin_id: string | null;
        body: string;
        internal: boolean;
      }[]
    >`
      SELECT author_kind::text AS author_kind, author_user_id::text AS author_user_id,
             author_admin_id::text AS author_admin_id, body, is_internal_note AS internal
        FROM support_messages WHERE ticket_id = ${ticketId}::uuid ORDER BY created_at, id`;
    return { ticket: { ...ticket! }, messages: messages.map((m) => ({ ...m })) };
  };
  const casesOf = async (id: string) =>
    (
      await worker.sql<
        {
          kind: string;
          subject: string | null;
          country: string | null;
          priority: number;
          status: string;
          sla_due_at: string;
        }[]
      >`
        SELECT kind::text AS kind, subject_user_id::text AS subject, country::text AS country,
               priority, status::text AS status, sla_due_at::text AS sla_due_at
          FROM moderation_cases
         WHERE source_table = 'contact_submissions' AND source_id = ${id}::uuid`
    ).map((row) => ({ ...row }));
  const ticketsFor = async (email: string) =>
    (
      await worker.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM support_tickets WHERE contact_email = ${email}::citext`
    )[0]!.n;

  test('support: one web_form ticket with the message first, linked to the submission', async () => {
    const id = await submission({ topic: 'Billing', message: 'Please help' });
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, privacyRequests: 0, failed: 0 });
    const row = await state(id);
    expect(row).toMatchObject({ status: 'routed', routed_to: 'support' });
    const { ticket, messages } = await ticketOf(row.ticket_id!);
    expect(ticket).toMatchObject({
      user_id: null,
      channel: 'web_form',
      subject: 'Billing',
      status: 'pending_agent',
      priority: defaults.ticket,
      due_set: true,
    });
    expect(ticket.contact_email).toMatch(/^p0640-.+@example\.invalid$/);
    // A visitor wrote it: neither a member nor an admin (0198).
    expect(messages).toEqual([
      {
        author_kind: 'visitor',
        author_user_id: null,
        author_admin_id: null,
        body: 'Please help',
        internal: false,
      },
    ]);
    expect(await casesOf(id)).toEqual([]);
  });

  test('a message longer than a ticket message: (n/m) parts in order, the markers off give it back', async () => {
    const text = 'a'.repeat(MESSAGE_BODY_MAX) + 'b'.repeat(1000);
    const id = await submission({ message: text });
    await run([id]);
    const { messages } = await ticketOf((await state(id)).ticket_id!);
    expect(messages).toHaveLength(2);
    const bodies = messages.map((m, index) => {
      const marker = partMarker(index + 1, messages.length);
      expect(m.body.startsWith(marker)).toBe(true);
      expect(m.body.length).toBeLessThanOrEqual(MESSAGE_BODY_MAX);
      expect(m.author_kind).toBe('visitor');
      return m.body.slice(marker.length);
    });
    expect(bodies.join('')).toBe(text);
  });

  test('ck_support_messages_visitor: a visitor message naming a member or an admin is refused', async () => {
    const id = await submission({ message: 'Check' });
    await run([id]);
    const ticketId = (await state(id)).ticket_id!;
    for (const column of ['author_user_id', 'author_admin_id'] as const) {
      const code = await worker.sql`
        INSERT INTO support_messages (ticket_id, author_kind, ${worker.sql(column)}, body)
        VALUES (${ticketId}::uuid, 'visitor', ${crypto.randomUUID()}::uuid, 'x')`.then(
        () => 'ok',
        (error: { code?: string }) => error.code,
      );
      expect([column, code]).toEqual([column, '23514']);
    }
  });

  test('a safety report with an address: one safety ticket; not urgent, no case', async () => {
    const id = await submission({ kind: 'safety', category: 'scam_money', message: 'A scam' });
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, privacyRequests: 0, failed: 0 });
    const row = await state(id);
    expect(row).toMatchObject({ status: 'routed', routed_to: 'support' });
    const { ticket, messages } = await ticketOf(row.ticket_id!);
    expect(ticket).toMatchObject({ channel: 'safety', priority: defaults.ticket });
    expect(messages.map((m) => m.body)).toEqual(['A scam']);
    expect(await casesOf(id)).toEqual([]);
  });

  test('an urgent safety report: the safety ticket and one safety_escalation case, due at its SLA', async () => {
    const id = await submission({ kind: 'safety', category: 'under_18' });
    expect(await run([id])).toEqual({ tickets: 1, cases: 1, privacyRequests: 0, failed: 0 });
    const row = await state(id);
    expect(row).toMatchObject({ status: 'routed', routed_to: 'safety_case' });
    const { ticket } = await ticketOf(row.ticket_id!);
    expect(ticket).toMatchObject({ channel: 'safety', priority: TICKET_PRIORITY_URGENT });
    expect(await casesOf(id)).toEqual([
      {
        kind: 'safety_escalation',
        subject: null,
        country: null,
        priority: CASE_PRIORITY.highest,
        status: 'queued',
        sla_due_at: row.sla_due_at,
      },
    ]);
  });

  test('an anonymous safety report: one case and no ticket, urgent or not; highest only if urgent', async () => {
    const normal = await submission({ kind: 'safety', email: null, category: 'hate' });
    const urgent = await submission({ kind: 'safety', email: null, category: 'threats_violence' });
    expect(await run([normal, urgent])).toEqual({
      tickets: 0,
      cases: 2,
      privacyRequests: 0,
      failed: 0,
    });
    for (const [id, priority] of [
      [normal, defaults.safetyCase],
      [urgent, CASE_PRIORITY.highest],
    ] as const) {
      const row = await state(id);
      expect(row).toMatchObject({ status: 'routed', routed_to: 'safety_case', ticket_id: null });
      expect(await casesOf(id)).toMatchObject([
        { kind: 'safety_escalation', status: 'queued', priority, sla_due_at: row.sla_due_at },
      ]);
    }
    expect(defaults.safetyCase).toBeLessThan(CASE_PRIORITY.highest);
  });

  test('held over public.forms: each report gets its case only, highest only if urgent; no ticket', async () => {
    const email = `p0640-held-${crypto.randomUUID()}@example.invalid`;
    const urgent = await submission({
      kind: 'safety',
      email,
      category: 'under_18',
      routedTo: HELD_RATE_LIMIT,
    });
    const normal = await submission({
      kind: 'safety',
      email,
      category: 'harassment',
      routedTo: HELD_RATE_LIMIT,
    });
    expect(await run([urgent, normal])).toEqual({
      tickets: 0,
      cases: 2,
      privacyRequests: 0,
      failed: 0,
    });
    for (const id of [urgent, normal]) {
      expect(await state(id)).toMatchObject({
        status: 'routed',
        routed_to: 'safety_case',
        ticket_id: null,
      });
    }
    expect((await casesOf(urgent)).map((c) => c.priority)).toEqual([CASE_PRIORITY.highest]);
    expect((await casesOf(normal)).map((c) => c.priority)).toEqual([defaults.safetyCase]);
    expect(await ticketsFor(email)).toBe(0);
  });

  test('a second run opens nothing new', async () => {
    const support = await submission();
    const safety = await submission({ kind: 'safety', category: 'under_18' });
    const anonymous = await submission({ kind: 'safety', email: null });
    expect(await run([support, safety, anonymous])).toEqual({
      tickets: 2,
      cases: 2,
      privacyRequests: 0,
      failed: 0,
    });
    const before = await Promise.all([support, safety, anonymous].map(state));
    expect(await run([support, safety, anonymous])).toEqual({
      tickets: 0,
      cases: 0,
      privacyRequests: 0,
      failed: 0,
    });
    expect(await Promise.all([support, safety, anonymous].map(state))).toEqual(before);
    expect((await casesOf(safety)).length + (await casesOf(anonymous)).length).toBe(2);
  });

  test('a failed opener leaves the row new; the next run routes it exactly once', async () => {
    const email = `p0640-fail-${crypto.randomUUID()}@example.invalid`;
    const id = await submission({ kind: 'safety', email, category: 'threats_violence' });
    const other = await submission();
    // The ticket is written, then the case fails: the whole row rolls back.
    const failing: Openers = {
      ...sqlOpeners,
      safetyCase: () => Promise.reject(new Error('case store down')),
    };
    expect(await run([id, other], failing)).toEqual({
      tickets: 1,
      cases: 0,
      privacyRequests: 0,
      failed: 1,
    });
    expect(await state(id)).toMatchObject({ status: 'new', routed_to: null, ticket_id: null });
    expect(await ticketsFor(email)).toBe(0);
    expect(await casesOf(id)).toEqual([]);
    expect(await state(other)).toMatchObject({ status: 'routed' });
    // The job fails its run, so the runner retries; the log has counts only.
    const logger = recordingLogger();
    const job = createContactRoute({ openers: failing, onlyIds: [id] });
    await expect(job.handle({}, { database: worker, logger })).rejects.toThrow('not routed');
    expect(logger.lines.at(-1)?.fields).toEqual({
      tickets: 0,
      cases: 0,
      privacy_requests: 0,
      failed: 1,
    });
    expect(logger.lines.find((line) => line.level === 'error')).toEqual({
      level: 'error',
      message: 'website submission not routed',
      fields: { submission_id: id, error: 'Error' },
    });
    expect(await run([id])).toEqual({ tickets: 1, cases: 1, privacyRequests: 0, failed: 0 });
    expect(await ticketsFor(email)).toBe(1);
    expect(await casesOf(id)).toHaveLength(1);
    expect(await run([id])).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
  });

  test('P-1202: the job sends the support inbox one queue.counts per channel a ticket opened on, after the run; a failed publish is logged, never failing the run', async () => {
    const sent: string[] = [];
    let closed = 0;
    let fail = false;
    const events = () => ({
      supportQueueChanged: (channel: 'web_form' | 'safety') => {
        if (fail) return Promise.reject(new TypeError('relay down'));
        sent.push(channel);
        return Promise.resolve();
      },
      close: () => void (closed += 1),
    });
    const ids = [
      await submission(),
      await submission(),
      await submission({
        kind: 'safety',
        email: `p1202-${crypto.randomUUID()}@example.invalid`,
        category: 'threats_violence',
      }),
    ];
    const logger = recordingLogger();
    await createContactRoute({ onlyIds: ids, events }).handle({}, { database: worker, logger });
    expect(sent).toEqual(['safety', 'web_form']);
    expect(closed).toBe(1);
    // Nothing opened: nothing sent, no connection made.
    await createContactRoute({ onlyIds: ids, events }).handle({}, { database: worker, logger });
    expect(sent).toHaveLength(2);
    expect(closed).toBe(1);
    // A relay that fails: logged by class, the run still succeeds.
    fail = true;
    const more = await submission();
    const quiet = recordingLogger();
    await createContactRoute({ onlyIds: [more], events }).handle(
      {},
      { database: worker, logger: quiet },
    );
    expect(quiet.lines.find((line) => line.level === 'warn')).toEqual({
      level: 'warn',
      message: 'support queue.counts not published',
      fields: { error: 'TypeError' },
    });
    expect(closed).toBe(2);
  });

  test('a poisoned row (always refused) does not stop the others; the run fails, naming only its id and error class', async () => {
    const email = `p0640-poison-${crypto.randomUUID()}@example.invalid`;
    const poisoned = await submission({ kind: 'safety', email, category: 'threats_violence' });
    const before = await submission();
    const after = await submission();
    // A permanent refusal from the database itself (check_violation), every run.
    const poisoning: Openers = {
      ...sqlOpeners,
      safetyCase: (tx, row) =>
        row.id === poisoned
          ? Promise.reject(Object.assign(new Error(`refused ${email}`), { code: '23514' }))
          : sqlOpeners.safetyCase(tx, row),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const logger = recordingLogger();
      const job = createContactRoute({ openers: poisoning, onlyIds: [before, poisoned, after] });
      await expect(job.handle({}, { database: worker, logger })).rejects.toThrow('not routed');
      const errors = logger.lines.filter((line) => line.level === 'error');
      expect(errors).toEqual([
        {
          level: 'error',
          message: 'website submission not routed',
          fields: { submission_id: poisoned, error: 'Error 23514' },
        },
      ]);
      expect(JSON.stringify(logger.lines)).not.toContain(email);
      expect(await state(poisoned)).toMatchObject({ status: 'new', ticket_id: null });
    }
    expect(await state(before)).toMatchObject({ status: 'routed' });
    expect(await state(after)).toMatchObject({ status: 'routed' });
    expect(await ticketsFor(email)).toBe(0);
  });

  test('spam-marked support and safety rows are left alone', async () => {
    const support = await submission();
    const safety = await submission({ kind: 'safety', category: 'threats_violence' });
    await worker.sql`
      UPDATE contact_submissions SET spam_marked_at = now()
       WHERE id = ANY (${uuidList([support, safety])}::uuid[])`;
    expect(await run([support, safety])).toEqual({
      tickets: 0,
      cases: 0,
      privacyRequests: 0,
      failed: 0,
    });
    for (const id of [support, safety]) {
      expect(await state(id)).toMatchObject({ status: 'new', routed_to: null, ticket_id: null });
      expect(await casesOf(id)).toEqual([]);
    }
  });

  test('a row that is no longer new (routed_to empty) is left alone', async () => {
    const id = await submission({ kind: 'safety', category: 'threats_violence' });
    await worker.sql`UPDATE contact_submissions SET status = 'triaged' WHERE id = ${id}::uuid`;
    expect(await run([id])).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
    expect(await state(id)).toMatchObject({ status: 'triaged', routed_to: null, ticket_id: null });
    expect(await casesOf(id)).toEqual([]);
  });

  test('a row staff already linked to a ticket is routed with that ticket: no second ticket', async () => {
    const email = `p0640-linked-${crypto.randomUUID()}@example.invalid`;
    const id = await submission({ email });
    const [ticket] = await worker.sql<{ id: string }[]>`
      INSERT INTO support_tickets (contact_email, channel, subject, status)
      VALUES (${email}::citext, 'web_form', 'Linked by staff', 'pending_agent')
      RETURNING id::text AS id`;
    await worker.sql`
      UPDATE contact_submissions SET ticket_id = ${ticket!.id}::uuid WHERE id = ${id}::uuid`;
    expect(await run([id])).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
    expect(await state(id)).toMatchObject({
      status: 'routed',
      routed_to: 'support',
      ticket_id: ticket!.id,
    });
    expect(await ticketsFor(email)).toBe(1);
    expect((await ticketOf(ticket!.id)).messages).toEqual([]);
  });

  test('a safety report whose case already exists is routed with that one case', async () => {
    const id = await submission({ kind: 'safety', email: null, category: 'harassment' });
    const [existing] = await worker.sql<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, status, sla_due_at)
      SELECT 'safety_escalation', 'contact_submissions', c.id, 'queued', c.sla_due_at
        FROM contact_submissions c WHERE c.id = ${id}::uuid
      RETURNING id::text AS id`;
    expect(await run([id])).toEqual({ tickets: 0, cases: 1, privacyRequests: 0, failed: 0 });
    expect(await state(id)).toMatchObject({ status: 'routed', routed_to: 'safety_case' });
    const cases = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM moderation_cases
       WHERE source_table = 'contact_submissions' AND source_id = ${id}::uuid`;
    expect(cases.map((row) => row.id)).toEqual([existing!.id]);
  });

  test('split parts are stored in reading order: created_at alone orders them, each its own time', async () => {
    // A submission's message is at most 5,000 characters, so at most two parts.
    const text = 'a'.repeat(MESSAGE_BODY_MAX) + 'b'.repeat(900);
    const id = await submission({ message: text });
    await run([id]);
    const rows = await worker.sql<{ body: string; at: string }[]>`
      SELECT body, created_at::text AS at FROM support_messages
       WHERE ticket_id = ${(await state(id)).ticket_id!}::uuid ORDER BY created_at`;
    expect(rows).toHaveLength(2);
    rows.forEach((row, index) =>
      expect(row.body.startsWith(partMarker(index + 1, rows.length))).toBe(true),
    );
    expect(new Set(rows.map((row) => row.at)).size).toBe(rows.length);
  });

  // The stand-in for a concurrent routing run (or staff's A29 action) holding the row, as #622
  // does for submit_age_check: a locked row is skipped, never waited on, and the next run routes it.
  test('a row locked by another transaction is skipped, then routed by the next run', async () => {
    const other = createDatabase({
      url: workerUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    try {
      const id = await submission();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = other.sql.begin(async (tx) => {
        await tx`SELECT id FROM contact_submissions WHERE id = ${id}::uuid FOR UPDATE`;
        locked();
        await held;
      });
      await isLocked;
      expect(await run([id])).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
      expect(await state(id)).toMatchObject({ status: 'new', ticket_id: null });
      release();
      await holder;
      expect(await run([id])).toEqual({ tickets: 1, cases: 0, privacyRequests: 0, failed: 0 });
      expect(await state(id)).toMatchObject({ status: 'routed', routed_to: 'support' });
    } finally {
      await other.close();
    }
  });

  test('a row the API placeholders marked before P-0640 is routed', async () => {
    const id = await submission({ routedTo: PLACEHOLDER });
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, privacyRequests: 0, failed: 0 });
    expect(await state(id)).toMatchObject({ status: 'routed', routed_to: 'support' });
  });

  test('data_request and the other contact kinds stay new and unrouted (GAP-MOD14-34)', async () => {
    const ids = [
      await submission({ kind: 'data_request' }),
      await submission({ kind: 'general' }),
      await submission({ kind: 'press' }),
    ];
    expect(await run(ids)).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
    for (const id of ids) {
      expect(await state(id)).toMatchObject({ status: 'new', routed_to: null, ticket_id: null });
      expect(await casesOf(id)).toEqual([]);
    }
  });

  // P-0764 (TRX-539, GAP-MOD14-34; MOD-14 rule 17, MOD-16 rule 29; coordinator, 21 Dec 2026).
  const privacyRequestOf = async (submissionId: string) =>
    (
      await worker.sql<
        {
          kind: string;
          source: string;
          contact_email: string | null;
          user_id: string | null;
          status: string;
          public_ref: string;
          days: number;
        }[]
      >`
        SELECT kind::text AS kind, source, contact_email::text AS contact_email,
               user_id::text AS user_id, status, public_ref,
               round(extract(epoch FROM due_at - created_at) / 86400)::int AS days
          FROM privacy_requests WHERE contact_submission_id = ${submissionId}::uuid`
    ).map((row) => ({ ...row }));
  const stateOf = async (id: string) =>
    (
      await worker.sql<{ status: string; routed_to: string | null }[]>`
        SELECT status, routed_to FROM contact_submissions WHERE id = ${id}::uuid`
    ).map((row) => ({ ...row }))[0];

  test('P-0764: a data request whose topic names a kind opens one web-form privacy request, due by its SLA, naming no member', async () => {
    const topics = [
      ['access', 'access'],
      ['export', 'export'],
      ['rectify', 'rectify'],
      ['erase_account', 'erase_account'],
      ['object', 'object'],
      ['restrict_processing', 'restrict_processing'],
      // TRX-086: withdrawing consent is an objection.
      ['withdraw_consent', 'object'],
    ] as const;
    const ids: string[] = [];
    for (const [topic] of topics) {
      ids.push(await submission({ kind: 'data_request', topic }));
    }
    expect(await run(ids)).toEqual({
      tickets: 0,
      cases: 0,
      privacyRequests: topics.length,
      failed: 0,
    });
    for (const [index, [, kind]] of topics.entries()) {
      const id = ids[index]!;
      const [email] = await worker.sql<{ email: string }[]>`
        SELECT email::text AS email FROM contact_submissions WHERE id = ${id}::uuid`;
      expect(await privacyRequestOf(id)).toEqual([
        {
          kind,
          source: 'web_form',
          contact_email: email!.email,
          user_id: null,
          status: 'open',
          public_ref: expect.stringMatching(/^PR-\d+$/),
          days: 30,
        },
      ]);
      expect(await stateOf(id)).toEqual({ status: 'routed', routed_to: 'privacy_request' });
    }
    // A second run opens nothing more; the unique index refuses a second request for a submission.
    expect(await run(ids)).toEqual({ tickets: 0, cases: 0, privacyRequests: 0, failed: 0 });
    for (const id of ids) expect(await privacyRequestOf(id)).toHaveLength(1);
    const duplicate = await worker.sql
      .begin(async (tx) => {
        await tx`
          INSERT INTO privacy_requests (kind, source, contact_email, contact_submission_id, due_at)
          VALUES ('access', 'web_form', 'dup@example.invalid', ${ids[0]!}::uuid, now() + interval '30 days')`;
        return 'inserted';
      })
      .catch((error: { code?: string }) => error.code);
    expect(duplicate).toBe('23505');
  });

  test("P-0764, review of #742: a request from a member's own address still names no member (rule 22: an address is not an identity)", async () => {
    const email = `p0764-member-${crypto.randomUUID()}@example.invalid`;
    const [member] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${email}, 'Synthetic', 'active', 10) RETURNING id::text AS id`;
    try {
      const id = await submission({ kind: 'data_request', topic: 'access', email });
      expect(await run([id])).toEqual({ tickets: 0, cases: 0, privacyRequests: 1, failed: 0 });
      expect(await privacyRequestOf(id)).toEqual([
        expect.objectContaining({ kind: 'access', contact_email: email, user_id: null }),
      ]);
    } finally {
      await worker.sql`DELETE FROM users WHERE id = ${member!.id}::uuid`;
    }
  });

  test('P-0764: other, an unknown topic, no topic, erase_sensitive (no member identity) and a spam-marked request stay new for the DPO', async () => {
    const kept = [
      await submission({ kind: 'data_request', topic: 'other' }),
      await submission({ kind: 'data_request', topic: 'something else' }),
      await submission({ kind: 'data_request' }),
      // sensitive.erase would close an erase_sensitive request naming no member, with nothing erased.
      await submission({ kind: 'data_request', topic: 'erase_sensitive' }),
    ];
    const spam = await submission({ kind: 'data_request', topic: 'access' });
    await worker.sql`UPDATE contact_submissions SET spam_marked_at = now() WHERE id = ${spam}::uuid`;
    expect(await run([...kept, spam])).toEqual({
      tickets: 0,
      cases: 0,
      privacyRequests: 0,
      failed: 0,
    });
    for (const id of [...kept, spam]) {
      expect(await privacyRequestOf(id)).toEqual([]);
      expect((await stateOf(id))!.status).toBe('new');
    }
  });
});
