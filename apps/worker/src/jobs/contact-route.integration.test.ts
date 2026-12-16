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
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, failed: 0 });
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
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, failed: 0 });
    const row = await state(id);
    expect(row).toMatchObject({ status: 'routed', routed_to: 'support' });
    const { ticket, messages } = await ticketOf(row.ticket_id!);
    expect(ticket).toMatchObject({ channel: 'safety', priority: defaults.ticket });
    expect(messages.map((m) => m.body)).toEqual(['A scam']);
    expect(await casesOf(id)).toEqual([]);
  });

  test('an urgent safety report: the safety ticket and one safety_escalation case, due at its SLA', async () => {
    const id = await submission({ kind: 'safety', category: 'under_18' });
    expect(await run([id])).toEqual({ tickets: 1, cases: 1, failed: 0 });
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
    expect(await run([normal, urgent])).toEqual({ tickets: 0, cases: 2, failed: 0 });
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
    expect(await run([urgent, normal])).toEqual({ tickets: 0, cases: 2, failed: 0 });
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
    expect(await run([support, safety, anonymous])).toEqual({ tickets: 2, cases: 2, failed: 0 });
    const before = await Promise.all([support, safety, anonymous].map(state));
    expect(await run([support, safety, anonymous])).toEqual({ tickets: 0, cases: 0, failed: 0 });
    expect(await Promise.all([support, safety, anonymous].map(state))).toEqual(before);
    expect((await casesOf(safety)).length + (await casesOf(anonymous)).length).toBe(2);
  });

  test('a failed opener leaves the row new; the next run routes it exactly once', async () => {
    const email = `p0640-fail-${crypto.randomUUID()}@example.invalid`;
    const id = await submission({ kind: 'safety', email, category: 'threats_violence' });
    const other = await submission();
    // The ticket is written, then the case fails: the whole row rolls back.
    const failing: Openers = {
      ticket: sqlOpeners.ticket,
      safetyCase: () => Promise.reject(new Error('case store down')),
    };
    expect(await run([id, other], failing)).toEqual({ tickets: 1, cases: 0, failed: 1 });
    expect(await state(id)).toMatchObject({ status: 'new', routed_to: null, ticket_id: null });
    expect(await ticketsFor(email)).toBe(0);
    expect(await casesOf(id)).toEqual([]);
    expect(await state(other)).toMatchObject({ status: 'routed' });
    // The job fails its run, so the runner retries; the log has counts only.
    const logger = recordingLogger();
    const job = createContactRoute({ openers: failing, onlyIds: [id] });
    await expect(job.handle({}, { database: worker, logger })).rejects.toThrow('not routed');
    expect(logger.lines.at(-1)?.fields).toEqual({ tickets: 0, cases: 0, failed: 1 });
    expect(await run([id])).toEqual({ tickets: 1, cases: 1, failed: 0 });
    expect(await ticketsFor(email)).toBe(1);
    expect(await casesOf(id)).toHaveLength(1);
    expect(await run([id])).toEqual({ tickets: 0, cases: 0, failed: 0 });
  });

  test('a row the API placeholders marked before P-0640 is routed', async () => {
    const id = await submission({ routedTo: PLACEHOLDER });
    expect(await run([id])).toEqual({ tickets: 1, cases: 0, failed: 0 });
    expect(await state(id)).toMatchObject({ status: 'routed', routed_to: 'support' });
  });

  test('data_request and the other contact kinds stay new and unrouted (GAP-MOD14-34)', async () => {
    const ids = [
      await submission({ kind: 'data_request' }),
      await submission({ kind: 'general' }),
      await submission({ kind: 'press' }),
    ];
    expect(await run(ids)).toEqual({ tickets: 0, cases: 0, failed: 0 });
    for (const id of ids) {
      expect(await state(id)).toMatchObject({ status: 'new', routed_to: null, ticket_id: null });
      expect(await casesOf(id)).toEqual([]);
    }
  });
});
