import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import type { AuditContext, Scope } from '../admin-access';
import { createCaseExtras, supportTicketCases } from '../safety-cases';
import {
  postgresAdminSupportStore,
  postgresSupportEventTicket,
  postgresSupportStore,
  supportStreamEvents,
  supportTicketReassigner,
  withSupportStreamEvents,
  type AgentReply,
  type SupportEscalation,
} from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-14-API-03 (P-0546; ADM A27; rules 2, 4, 5, 7–12; TRX-331) on PostgreSQL, as the admin API:
// the queue in rule 12's order within scope (a ticket follows its member's country; a contact's
// is global-only); replies as the display name, setting the first response and the status, the
// member told; notes never on the member's side; patch with If-Match; merge; escalate through its
// port (503 unwired) and through MOD-09's case path (P-0552, GAP-MOD14-24); the reassigner. Each
// write's audit row is checked.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!adminUrl || !memberUrl || !ownerUrl)('support inbox on PostgreSQL', () => {
  let admin: Database;
  let member: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const admins: string[] = [];
  const told: { inTx: AgentReply[]; after: AgentReply[] } = { inTx: [], after: [] };
  const announcer = {
    inTransaction: (_tx: unknown, reply: AgentReply) => {
      told.inTx.push(reply);
      return Promise.resolve();
    },
    afterCommit: (reply: AgentReply) => {
      told.after.push(reply);
      return Promise.resolve();
    },
  };
  const GLOBAL: Scope[] = [{ kind: 'global', value: null }];

  beforeAll(async () => {
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    // Escalation cases point at their tickets by source only (no key), so they go first.
    await owner`
      DELETE FROM moderation_cases c USING support_tickets t
       WHERE c.source_table = 'support_tickets' AND c.source_id = t.id
         AND (t.user_id = ANY(${users}::uuid[]) OR t.contact_email LIKE ${`sup.${run}.%`})`;
    if (users.length > 0) {
      await owner`DELETE FROM support_client_ids WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM support_tickets WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner`DELETE FROM support_tickets WHERE contact_email LIKE ${`sup.${run}.%`}`;
    await owner.end();
    await admin.close();
    await member.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  /** An active admin holding the `support` role (so `support.tickets`) in `scope`; none when null. */
  const newAdmin = async (name = 'Tobi', scope: Scope | null = GLOBAL[0]!, role = 'support') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`sup.${run}.${admins.length}@1minit.com`}, 'Real Name', ${name}, 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    admins.push(row!.id);
    if (scope) {
      await owner`
        INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value)
        SELECT ${row!.id}::uuid, id, ${scope.kind}::scope_kind_t, ${scope.value}
          FROM admin_roles WHERE key = ${role}`;
    }
    return row!.id;
  };
  const newMember = async (country = 'NG') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email) VALUES (${`sup.${run}.m${users.length}@example.test`})
      RETURNING id::text AS id`;
    users.push(row!.id);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    return row!.id;
  };
  const memberTicket = async (memberId: string, body = 'Help please') =>
    (await postgresSupportStore(member).open(memberId, { clientId: crypto.randomUUID(), body }))
      .ticket;
  const contactTicket = async (local = 'c') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO support_tickets (contact_email, channel, subject)
      VALUES (${`sup.${run}.${local}@example.test`}, 'email', 'Contact') RETURNING id::text AS id`;
    return row!.id;
  };
  /** `caseScopes` are `cases.read`'s: none by default, so no safety ticket is seen (P-0641). */
  const actor = (adminId: string, scopes: Scope[] = GLOBAL, caseScopes: Scope[] = []) => ({
    adminId,
    scopes,
    caseScopes,
    context: { actorKind: 'admin', adminId, permissionKey: 'support.tickets' } as AuditContext,
  });
  const store = (escalation?: SupportEscalation) =>
    postgresAdminSupportStore(admin, { announcer, ...(escalation ? { escalation } : {}) });
  const audits = async (id: string) =>
    (
      await owner<{ action: string; after: unknown }[]>`
        SELECT action, after FROM admin_audit_log WHERE target_type = 'support_tickets'
           AND target_id = ${id} ORDER BY created_at, id`
    ).map((r) => ({ ...r }));
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'error',
    );
  const ticketRow = async (id: string) =>
    (
      await owner<
        {
          status: string;
          first: boolean;
          assigned: string | null;
          merged: string | null;
          solved: boolean;
        }[]
      >`
        SELECT status::text AS status, first_response_at IS NOT NULL AS first,
               assigned_admin_id::text AS assigned, merged_into_id::text AS merged,
               solved_at IS NOT NULL AS solved
          FROM support_tickets WHERE id = ${id}::uuid`
    ).map((r) => ({ ...r }))[0]!;

  test('a reply: the agent’s display name, first response and pending member, audited, the member told', async () => {
    const agent = await newAdmin('Tobi');
    const m = await newMember();
    const ticket = await memberTicket(m);
    told.inTx.length = 0;
    told.after.length = 0;
    const reply = await store().reply(actor(agent), ticket.id, 'Hello from support');
    expect(reply).toMatchObject({
      author_kind: 'agent',
      agent_display_name: 'Tobi',
      body: 'Hello from support',
      is_internal_note: false,
    });
    expect(await ticketRow(ticket.id)).toMatchObject({ status: 'pending_member', first: true });
    expect(await audits(ticket.id)).toEqual([
      { action: 'support.reply', after: { status: 'pending_member', message_id: reply.id } },
    ]);
    expect(told.inTx.map((r) => r.messageId)).toEqual([reply.id]);
    expect(told.after).toEqual(told.inTx);
    expect(told.after[0]).toMatchObject({
      memberId: m,
      ticketId: ticket.id,
      agentDisplayName: 'Tobi',
    });
    // The member reads it under the display name only.
    const seen = await postgresSupportStore(member).messages(m, ticket.id, undefined, 50);
    expect(seen.find((x) => x.id === reply.id)?.agent_display_name).toBe('Tobi');
    expect(JSON.stringify(seen)).not.toContain('Real Name');
    // A contact's ticket: the reply is stored, and no member is told.
    const contact = await contactTicket();
    told.inTx.length = 0;
    await store().reply(actor(agent), contact, 'Thanks for writing');
    expect(told.inTx).toEqual([]);
    // Closed or merged: refused.
    await owner`UPDATE support_tickets SET status = 'closed' WHERE id = ${ticket.id}::uuid`;
    expect(await codeOf(store().reply(actor(agent), ticket.id, 'Again'))).toBe('ticket_closed');
  });

  test('a note: audited, and never on the member’s side', async () => {
    const agent = await newAdmin();
    const m = await newMember();
    const ticket = await memberTicket(m);
    told.inTx.length = 0;
    const note = await store().note(actor(agent), ticket.id, 'STAFF ONLY: check payment');
    expect(note).toMatchObject({ is_internal_note: true });
    expect(told.inTx).toEqual([]);
    expect((await audits(ticket.id)).map((a) => a.action)).toEqual(['support.note']);
    expect(JSON.stringify(await audits(ticket.id))).not.toContain('STAFF ONLY');
    const seen = await postgresSupportStore(member).messages(m, ticket.id, undefined, 50);
    expect(JSON.stringify(seen)).not.toContain('STAFF ONLY');
    const detail = await store().detail(actor(agent), ticket.id);
    expect(
      detail!.messages.some((x) => x.is_internal_note && x.body.startsWith('STAFF ONLY')),
    ).toBe(true);
  });

  test('patch: status, priority, topic and assignee with If-Match, each audited; no change writes nothing', async () => {
    const [agent, other] = [await newAdmin(), await newAdmin('Ada')];
    const ticket = await memberTicket(await newMember());
    const { version } = (await store().detail(actor(agent), ticket.id))!;
    const changed = await store().patch(actor(agent), ticket.id, version, {
      status: 'solved',
      priority: 5,
      topic_key: 'billing',
      assigned_admin_id: other,
    });
    expect(changed.ticket).toMatchObject({
      status: 'solved',
      priority: 5,
      topic_key: 'billing',
      assigned_admin_id: other,
    });
    expect(await ticketRow(ticket.id)).toMatchObject({ solved: true, assigned: other });
    expect(await audits(ticket.id)).toEqual([
      {
        action: 'support.status.update',
        after: { status: 'solved', priority: 5, topic: 'billing' },
      },
      { action: 'support.assign', after: { assigned_admin_id: other } },
    ]);
    expect(await codeOf(store().patch(actor(agent), ticket.id, version, { priority: 1 }))).toBe(
      'precondition_failed',
    );
    const same = await store().patch(actor(agent), ticket.id, changed.version, { priority: 5 });
    expect(same.version).toBe(changed.version);
    expect(await audits(ticket.id)).toHaveLength(2);
    await owner`UPDATE admin_users SET status = 'suspended' WHERE id = ${other}::uuid`;
    const inactive = await store().patch(actor(agent), ticket.id, changed.version, {
      assigned_admin_id: null,
    });
    expect(inactive.ticket.assigned_admin_id).toBeNull();
    expect(
      await codeOf(
        store().patch(actor(agent), ticket.id, inactive.version, { assigned_admin_id: other }),
      ),
    ).toBe('validation');
  });

  test('patch: the assignee must hold support.tickets in a scope covering the ticket (422 out_of_scope)', async () => {
    const agent = await newAdmin();
    const [ng, gh, none, finance, global] = [
      await newAdmin('Ngozi', { kind: 'country', value: 'NG' }),
      await newAdmin('Kofi', { kind: 'country', value: 'GH' }),
      await newAdmin('Nobody', null),
      await newAdmin('Fola', GLOBAL[0]!, 'finance'),
      await newAdmin('Ada'),
    ];
    const ticket = await memberTicket(await newMember('NG'));
    const reasonOf = (promise: Promise<unknown>) =>
      promise.then(
        () => 'ok',
        (error: {
          code?: string;
          details?: { errors?: { path: string; code: string; message: string }[] };
        }) =>
          `${error.code}:${(error.details?.errors ?? []).map((e) => `${e.path}/${e.code}/${e.message.split(':')[0]}`).join()}`,
      );
    const { version } = (await store().detail(actor(agent), ticket.id))!;
    // Another permission held globally (finance has no support.tickets) does not cover it.
    for (const outside of [gh, none, finance]) {
      expect(
        await reasonOf(
          store().patch(actor(agent), ticket.id, version, { assigned_admin_id: outside }),
        ),
      ).toBe('validation:assigned_admin_id/not_allowed/Out of scope');
    }
    expect((await ticketRow(ticket.id)).assigned).toBeNull();
    expect(await audits(ticket.id)).toEqual([]);
    await store().patch(actor(agent), ticket.id, version, { assigned_admin_id: ng });
    expect((await ticketRow(ticket.id)).assigned).toBe(ng);
    // A contact's ticket is global-only: a country admin cannot take it, a global one can.
    const contact = await contactTicket();
    const c = (await store().detail(actor(agent), contact))!;
    expect(
      await reasonOf(store().patch(actor(agent), contact, c.version, { assigned_admin_id: ng })),
    ).toBe('validation:assigned_admin_id/not_allowed/Out of scope');
    const taken = await store().patch(actor(agent), contact, c.version, {
      assigned_admin_id: global,
    });
    expect(taken.ticket.assigned_admin_id).toBe(global);
  });

  test('merge: the same member only, never into itself; the source closes', async () => {
    const agent = await newAdmin();
    const m = await newMember();
    const first = await memberTicket(m);
    await owner`UPDATE support_tickets SET status = 'solved' WHERE id = ${first.id}::uuid`;
    const second = await memberTicket(m, 'Another question');
    expect(second.id).not.toBe(first.id);
    const target = await store().merge(actor(agent), first.id, second.id);
    expect(target.id).toBe(second.id);
    expect(await ticketRow(first.id)).toMatchObject({ status: 'closed', merged: second.id });
    expect((await audits(first.id)).map((a) => a.action)).toEqual(['support.merge']);
    expect(await codeOf(store().merge(actor(agent), second.id, second.id))).toBe('validation');
    expect(await codeOf(store().merge(actor(agent), first.id, second.id))).toBe('ticket_closed');
    const stranger = await memberTicket(await newMember());
    expect(await codeOf(store().merge(actor(agent), stranger.id, second.id))).toBe('validation');
  });

  test('escalate: the default port answers 503 and writes nothing; a wired port’s case is audited', async () => {
    const agent = await newAdmin();
    const memberId = await newMember();
    const ticket = await memberTicket(memberId);
    expect(await codeOf(store().escalate(actor(agent), ticket.id))).toBe('dependency_unavailable');
    expect(await audits(ticket.id)).toEqual([]);
    const opened: unknown[] = [];
    const wired: SupportEscalation = {
      open: (_tx, input) => {
        opened.push(input);
        return Promise.resolve({ caseRef: 'SE-301', reopened: false });
      },
    };
    expect(await store(wired).escalate(actor(agent), ticket.id)).toEqual({ case_ref: 'SE-301' });
    expect(opened).toEqual([{ ticketId: ticket.id, memberId: memberId }]);
    expect(await audits(ticket.id)).toEqual([
      { action: 'support.escalate', after: { case_ref: 'SE-301', case_reopened: false } },
    ]);
  });

  // P-0552 (GAP-MOD14-24, TRX-337; coordinator 16 Dec 2026): production's port, MOD-09's
  // `supportTicketCases`, on the ticket's one `safety_escalation` case.
  const ACK_MINUTES = 20;
  const ACK_KEY = 'safety.ack_target_minutes';
  const withAck = <T>(run: () => Promise<T>, minutes: number | null = ACK_MINUTES) =>
    withRemoteConfigForTest({ [ACK_KEY]: minutes }, run, ownerUrl);
  const casesOf = async (ticketId: string) =>
    (
      await owner<
        {
          id: string;
          kind: string;
          subject: string | null;
          country: string | null;
          priority: number;
          status: string;
          claimed_by: string | null;
          claimed: boolean;
          decision: string | null;
          decided_at: string | null;
          due_in_minutes: number;
        }[]
      >`
        SELECT id::text AS id, kind::text AS kind, subject_user_id::text AS subject,
               country::text AS country, priority, status::text AS status,
               claimed_by::text AS claimed_by, claimed_at IS NOT NULL AS claimed,
               decision::text AS decision,
               to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at,
               (extract(epoch FROM sla_due_at - now()) / 60)::float8 AS due_in_minutes
          FROM moderation_cases
         WHERE source_table = 'support_tickets' AND source_id = ${ticketId}::uuid`
    ).map((r) => ({ ...r }));
  const escalations = async (id: string) =>
    (
      await owner<{ before: unknown; after: unknown }[]>`
        SELECT before, after FROM admin_audit_log
         WHERE target_type = 'support_tickets' AND target_id = ${id}
           AND action = 'support.escalate'
         ORDER BY created_at, id`
    ).map((r) => ({ ...r }));
  const ticketJson = async (id: string) =>
    (
      await owner<{ row: unknown }[]>`
      SELECT to_jsonb(t) AS row FROM support_tickets t WHERE id = ${id}::uuid`
    )[0]!.row;

  test('escalate on A14: one safety_escalation case per ticket, highest priority, due at the ack target; again, the same case and another audit row; the ticket unchanged', async () => {
    const agent = await newAdmin();
    // A country no queue assertion here uses: the ticket stays in the queue afterwards.
    const memberId = await newMember('QU');
    const ticket = await memberTicket(memberId);
    const before = await ticketJson(ticket.id);
    const first = await withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id));
    const [kase, ...more] = await casesOf(ticket.id);
    expect(more).toEqual([]);
    expect(first).toEqual({ case_ref: kase!.id });
    expect(kase).toMatchObject({
      kind: 'safety_escalation',
      subject: memberId,
      country: 'QU',
      priority: CASE_PRIORITY.highest,
      status: 'queued',
      claimed_by: null,
    });
    expect(kase!.due_in_minutes).toBeGreaterThan(ACK_MINUTES - 1);
    expect(kase!.due_in_minutes).toBeLessThanOrEqual(ACK_MINUTES);
    const again = await withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id));
    expect(again).toEqual(first);
    expect((await casesOf(ticket.id)).map((c) => c.id)).toEqual([kase!.id]);
    expect(await escalations(ticket.id)).toEqual([
      { before: null, after: { case_ref: kase!.id, case_reopened: false } },
      {
        before: { case_status: 'queued', decision: null, decided_at: null },
        after: { case_ref: kase!.id, case_reopened: false },
      },
    ]);
    expect((await audits(ticket.id)).map((a) => a.action)).toEqual([
      'support.escalate',
      'support.escalate',
    ]);
    // Rule 6 of the ruling: the ticket's status, channel and every other column stay as they were.
    expect(await ticketJson(ticket.id)).toEqual(before);
    // A closed ticket can still be escalated, to the same case.
    await owner`UPDATE support_tickets SET status = 'closed' WHERE id = ${ticket.id}::uuid`;
    expect(
      await withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id)),
    ).toEqual(first);
  });

  test('escalate on A14: a contact’s ticket opens a case with no subject and no country', async () => {
    const agent = await newAdmin();
    const contact = await contactTicket('esc');
    const { case_ref } = await withAck(() =>
      store(supportTicketCases).escalate(actor(agent), contact),
    );
    expect(await casesOf(contact)).toEqual([
      expect.objectContaining({ id: case_ref, subject: null, country: null, status: 'queued' }),
    ]);
  });

  test('escalate on A14: a decided or closed case goes back to the queue, due afresh, its claim and decision cleared, so QA no longer takes it; an open one is left as it is', async () => {
    const [agent, reviewer] = [await newAdmin(), await newAdmin('Ada')];
    const ticket = await memberTicket(await newMember());
    const { case_ref } = await withAck(() =>
      store(supportTicketCases).escalate(actor(agent), ticket.id),
    );
    // A14's QA through its real store, as another admin than the one who decided.
    const qa = () =>
      createCaseExtras(admin).qa(
        {
          ...actor(reviewer),
          context: {
            actorKind: 'admin',
            adminId: reviewer,
            permissionKey: 'cases.assign',
          } as AuditContext,
        },
        case_ref,
        { verdict: 'agree' },
      );
    // postgres.js sends a time with milliseconds only; the store writes it with microseconds.
    const decidedAtSet = '2026-12-01T10:00:00.123Z';
    const decidedAt = '2026-12-01T10:00:00.123000Z';
    // An approval the case once waited on (A14a): nothing clears the pointer after it has run.
    const [approval] = await owner<{ id: string }[]>`
      INSERT INTO admin_approvals (permission_key, action, target_type, target_id, reason,
                                   requested_by)
      VALUES ('cases.assign', 'case.decide', 'moderation_cases', ${case_ref},
              'Synthetic test approval', ${agent}::uuid)
      RETURNING id::text AS id`;
    for (const ended of ['decided', 'closed']) {
      // Decided, sampled for QA and not yet reviewed: what QA takes (case-extras-store.ts).
      await owner`
        UPDATE moderation_cases
           SET status = ${ended}::case_status_t, decided_at = ${decidedAtSet}::timestamptz,
               decision = 'dismiss', claimed_by = ${agent}::uuid, claimed_at = now(),
               sla_due_at = now() - interval '1 day', sampled_for_qa = true, qa_verdict = NULL,
               pending_approval_id = ${approval!.id}::uuid
         WHERE id = ${case_ref}::uuid`;
      expect(
        await withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id)),
      ).toEqual({ case_ref });
      const [kase] = await casesOf(ticket.id);
      expect(kase).toMatchObject({
        id: case_ref,
        status: 'queued',
        claimed_by: null,
        claimed: false,
        decision: null,
        decided_at: null,
      });
      expect(kase!.due_in_minutes).toBeGreaterThan(ACK_MINUTES - 1);
      const [pointer] = await owner<{ pending: string | null }[]>`
        SELECT pending_approval_id::text AS pending FROM moderation_cases WHERE id = ${case_ref}::uuid`;
      expect(pointer!.pending).toBeNull();
      // The history the reopen cleared is in the escalation's audit row.
      expect((await escalations(ticket.id)).at(-1)).toEqual({
        before: { case_status: ended, decision: 'dismiss', decided_at: decidedAt },
        after: { case_ref, case_reopened: true },
      });
      const refused = await qa().then(
        () => null,
        (error: { code?: string; message?: string }) => error,
      );
      expect(refused).toMatchObject({
        code: 'illegal_state',
        message: 'Only a decided case sampled for QA takes a verdict.',
      });
    }
    await owner`DELETE FROM admin_approvals WHERE id = ${approval!.id}::uuid`;
    // Claimed, overdue and carrying a decision: still open, so its claim, due time and decision
    // stay, and QA still takes it (the control for the refusals above).
    await owner`
      UPDATE moderation_cases
         SET status = 'claimed', claimed_by = ${agent}::uuid, claimed_at = now(),
             sla_due_at = now() - interval '1 day', decision = 'dismiss',
             decided_at = ${decidedAtSet}::timestamptz
       WHERE id = ${case_ref}::uuid`;
    await withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id));
    const [kase] = await casesOf(ticket.id);
    expect(kase).toMatchObject({
      status: 'claimed',
      claimed_by: agent,
      decision: 'dismiss',
      decided_at: decidedAt,
    });
    expect(kase!.due_in_minutes).toBeLessThan(0);
    expect((await escalations(ticket.id)).at(-1)).toEqual({
      before: { case_status: 'claimed', decision: 'dismiss', decided_at: decidedAt },
      after: { case_ref, case_reopened: false },
    });
    expect(await qa()).toEqual({ followupCaseId: null });
  });

  test('escalate on A14: a failure after the case is written leaves no case and no audit row; no ack target, or zero, is 503', async () => {
    const agent = await newAdmin();
    const ticket = await memberTicket(await newMember());
    const failing: SupportEscalation = {
      open: async (tx, input) => {
        await supportTicketCases.open(tx, input);
        throw new Error('after the case');
      },
    };
    expect(await codeOf(withAck(() => store(failing).escalate(actor(agent), ticket.id)))).toBe(
      'error',
    );
    expect(await casesOf(ticket.id)).toEqual([]);
    expect(await audits(ticket.id)).toEqual([]);
    expect(
      await codeOf(
        withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id), null),
      ),
    ).toBe('dependency_unavailable');
    // Zero minutes would make the case overdue the moment it opens: not a usable target either.
    expect(
      await codeOf(withAck(() => store(supportTicketCases).escalate(actor(agent), ticket.id), 0)),
    ).toBe('dependency_unavailable');
    expect(await casesOf(ticket.id)).toEqual([]);
    expect(await audits(ticket.id)).toEqual([]);
  });

  test('escalate on A14: a ticket out of scope is 404 and opens no case', async () => {
    const agent = await newAdmin();
    const ticket = await memberTicket(await newMember('NG'));
    const GH: Scope[] = [{ kind: 'country', value: 'GH' }];
    expect(
      await codeOf(withAck(() => store(supportTicketCases).escalate(actor(agent, GH), ticket.id))),
    ).toBe('not_found');
    expect(await casesOf(ticket.id)).toEqual([]);
    expect(await audits(ticket.id)).toEqual([]);
  });

  test('scope: a country admin sees their country’s tickets; a ticket follows its member; a contact is global-only', async () => {
    const agent = await newAdmin();
    const ng = await newMember('NG');
    const ticket = await memberTicket(ng);
    const contact = await contactTicket();
    const NG: Scope[] = [{ kind: 'country', value: 'NG' }];
    const GH: Scope[] = [{ kind: 'country', value: 'GH' }];
    const ids = async (scopes: Scope[]) =>
      (await store().queue({ adminId: agent, scopes, caseScopes: [] }, {}, 500)).map((t) => t.id);
    expect(await ids(NG)).toContain(ticket.id);
    expect(await ids(NG)).not.toContain(contact);
    expect(await ids(GH)).not.toContain(ticket.id);
    expect(await ids(GLOBAL)).toEqual(expect.arrayContaining([ticket.id, contact]));
    expect(await store().detail(actor(agent, GH), ticket.id)).toBeNull();
    expect(await codeOf(store().reply(actor(agent, GH), ticket.id, 'x'))).toBe('not_found');
    // The member moves: the ticket moves with them.
    await owner`UPDATE users SET country = 'GH' WHERE id = ${ng}::uuid`;
    expect(await ids(NG)).not.toContain(ticket.id);
    expect(await ids(GH)).toContain(ticket.id);
    expect(await ids([])).toEqual([]);
  });

  test('queue: priority first, then oldest; filters; pages by position', async () => {
    const agent = await newAdmin();
    const m = await newMember('KE');
    const a = await memberTicket(m);
    await owner`UPDATE support_tickets SET status = 'solved' WHERE id = ${a.id}::uuid`;
    const b = await memberTicket(m, 'Second');
    await owner`UPDATE support_tickets SET priority = 5, assigned_admin_id = ${agent}::uuid WHERE id = ${b.id}::uuid`;
    const KE: Scope[] = [{ kind: 'country', value: 'KE' }];
    const q = (filter = {}, limit = 50) => store().queue(actor(agent, KE), filter, limit);
    expect((await q()).map((t) => t.id)).toEqual([b.id, a.id]);
    expect((await q({ status: 'solved' })).map((t) => t.id)).toEqual([a.id]);
    expect((await q({ assigned: 'me' })).map((t) => t.id)).toEqual([b.id]);
    expect((await q({ assigned: 'none' })).map((t) => t.id)).toEqual([a.id]);
    expect((await q({ priority: 5, channel: 'in_app_chat' })).map((t) => t.id)).toEqual([b.id]);
    const page = await q({}, 1);
    const [p, at] = page[0]!.position.split(':');
    expect(
      (await q({ after: { priority: Number(p), at: at!, id: page[0]!.id } })).map((t) => t.id),
    ).toEqual([a.id]);
  });

  test('the reassigner: a leaver’s open tickets go to the queue or the admin picked; solved ones stay', async () => {
    const [leaver, heir] = [await newAdmin(), await newAdmin()];
    const m = await newMember();
    const open = await memberTicket(m);
    await owner`UPDATE support_tickets SET assigned_admin_id = ${leaver}::uuid WHERE id = ${open.id}::uuid`;
    const done = await memberTicket(await newMember());
    await owner`UPDATE support_tickets SET assigned_admin_id = ${leaver}::uuid, status = 'solved' WHERE id = ${done.id}::uuid`;
    const moved = await withAdminTx(admin, (tx) =>
      supportTicketReassigner.reassign(tx, {
        adminId: leaver,
        reassignTo: heir,
        approvalId: crypto.randomUUID(),
      }),
    );
    expect(moved).toBe(1);
    expect((await ticketRow(open.id)).assigned).toBe(heir);
    expect((await ticketRow(done.id)).assigned).toBe(leaver);
    expect(
      await withAdminTx(admin, (tx) =>
        supportTicketReassigner.reassign(tx, {
          adminId: heir,
          reassignTo: null,
          approvalId: crypto.randomUUID(),
        }),
      ),
    ).toBe(1);
    expect((await ticketRow(open.id)).assigned).toBeNull();
  });

  test('the reassigner: a ticket the picked admin’s scope does not cover goes back to the queue', async () => {
    const leaver = await newAdmin();
    const heir = await newAdmin('Kofi', { kind: 'country', value: 'GH' });
    const [inGh, inNg, contact] = [
      await memberTicket(await newMember('GH')),
      await memberTicket(await newMember('NG')),
      { id: await contactTicket() },
    ];
    await owner`UPDATE support_tickets SET assigned_admin_id = ${leaver}::uuid
                 WHERE id = ANY(${[inGh.id, inNg.id, contact.id]}::uuid[])`;
    const moved = await withAdminTx(admin, (tx) =>
      supportTicketReassigner.reassign(tx, {
        adminId: leaver,
        reassignTo: heir,
        approvalId: crypto.randomUUID(),
      }),
    );
    expect(moved).toBe(3);
    expect((await ticketRow(inGh.id)).assigned).toBe(heir);
    expect((await ticketRow(inNg.id)).assigned).toBeNull();
    expect((await ticketRow(contact.id)).assigned).toBeNull();
  });

  test('a merged ticket never reopens: PATCH answers 409, and so does a reply', async () => {
    const agent = await newAdmin();
    const m = await newMember();
    const first = await memberTicket(m);
    await owner`UPDATE support_tickets SET status = 'solved' WHERE id = ${first.id}::uuid`;
    const second = await memberTicket(m, 'Another question');
    await store().merge(actor(agent), first.id, second.id);
    const { version } = (await store().detail(actor(agent), first.id))!;
    expect(await codeOf(store().patch(actor(agent), first.id, version, { status: 'open' }))).toBe(
      'ticket_closed',
    );
    // A change that would change nothing is refused too, not answered as a no-op.
    expect(await codeOf(store().patch(actor(agent), first.id, version, { status: 'closed' }))).toBe(
      'ticket_closed',
    );
    expect(await codeOf(store().reply(actor(agent), first.id, 'Hello'))).toBe('ticket_closed');
    expect(await ticketRow(first.id)).toMatchObject({ status: 'closed', merged: second.id });
  });

  test('merge: never into a closed or merged target; never across contact addresses', async () => {
    const agent = await newAdmin();
    const m = await newMember();
    const pair = async () => {
      const a = await memberTicket(m);
      await owner`UPDATE support_tickets SET status = 'solved' WHERE id = ${a.id}::uuid`;
      const b = await memberTicket(m, 'Another question');
      return [a.id, b.id] as const;
    };
    const [source, closed] = await pair();
    await owner`UPDATE support_tickets SET status = 'closed' WHERE id = ${closed}::uuid`;
    expect(await codeOf(store().merge(actor(agent), source, closed))).toBe('ticket_closed');
    // A merged target left open (as no route can leave it) still refuses: the merge check itself.
    const [other, merged] = await pair();
    await owner`UPDATE support_tickets SET merged_into_id = ${source}::uuid, status = 'open'
                 WHERE id = ${merged}::uuid`;
    expect(await codeOf(store().merge(actor(agent), other, merged))).toBe('ticket_closed');
    expect(await ticketRow(other)).toMatchObject({ merged: null });
    const [x, y] = [await contactTicket('x'), await contactTicket('y')];
    expect(await codeOf(store().merge(actor(agent), x, y))).toBe('validation');
    expect(await ticketRow(x)).toMatchObject({ merged: null });
  });

  test('scope own: an admin sees and answers tickets assigned to them, and no others', async () => {
    const own = await newAdmin('Ola', null);
    const OWN: Scope[] = [{ kind: 'own', value: null }];
    const [mine, theirs] = [
      await memberTicket(await newMember()),
      await memberTicket(await newMember()),
    ];
    await owner`UPDATE support_tickets SET assigned_admin_id = ${own}::uuid WHERE id = ${mine.id}::uuid`;
    expect((await store().detail(actor(own, OWN), mine.id))?.ticket.id).toBe(mine.id);
    expect((await store().reply(actor(own, OWN), mine.id, 'On it')).body).toBe('On it');
    expect(await store().detail(actor(own, OWN), theirs.id)).toBeNull();
    expect(await codeOf(store().reply(actor(own, OWN), theirs.id, 'Hi'))).toBe('not_found');
  });

  test('a contact’s address is masked in the queue and the conversation', async () => {
    const agent = await newAdmin();
    const id = await contactTicket('mask');
    const address = `sup.${run}.mask@example.test`;
    const detail = (await store().detail(actor(agent), id))!;
    expect(detail.ticket.contact_email_masked).toBe('s***@example.test');
    const queue = await store().queue(actor(agent), { channel: 'email' }, 500);
    expect(queue.find((t) => t.id === id)?.contact_email_masked).toBe('s***@example.test');
    expect(JSON.stringify({ detail, queue })).not.toContain(address);
  });

  test('P-0761: the conversation carries the member’s nickname and locale; nulls for a contact, a member with no profile, and a deleted member; out of scope stays 404', async () => {
    const agent = await newAdmin();
    const memberId = await newMember();
    await owner`UPDATE users SET locale = 'pcm' WHERE id = ${memberId}::uuid`;
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${memberId}::uuid, 'Adaeze', DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    const id = await memberTicket(memberId);
    const detail = (await store().detail(actor(agent), id.id))!;
    expect(detail.member).toEqual({ member_nickname: 'Adaeze', member_locale: 'pcm' });

    // No profile yet: the locale, no nickname.
    const bare = await newMember();
    const bareTicket = await memberTicket(bare);
    expect((await store().detail(actor(agent), bareTicket.id))!.member).toEqual({
      member_nickname: null,
      member_locale: 'en',
    });

    const contact = await contactTicket('p0761');
    expect((await store().detail(actor(agent), contact))!.member).toEqual({
      member_nickname: null,
      member_locale: null,
    });

    // Out of scope: the same 404 as before, nothing about the member.
    expect(
      await store().detail(actor(agent, [{ kind: 'country', value: 'GH' }]), id.id),
    ).toBeNull();

    // ck_users_name_onboarding: past onboarding a member has a first name.
    await owner`
      UPDATE users SET first_name = 'Synthetic', status = 'deleted', deleted_at = now()
       WHERE id = ${memberId}::uuid`;
    expect((await store().detail(actor(agent), id.id))!.member).toEqual({
      member_nickname: null,
      member_locale: null,
    });
  });

  test('a second reply leaves the first response time alone', async () => {
    const agent = await newAdmin();
    const ticket = await memberTicket(await newMember());
    await store().reply(actor(agent), ticket.id, 'First');
    const first = async () =>
      (
        await owner<{ at: string }[]>`
          SELECT first_response_at::text AS at FROM support_tickets WHERE id = ${ticket.id}::uuid`
      )[0]!.at;
    const before = await first();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store().reply(actor(agent), ticket.id, 'Second');
    expect(await first()).toBe(before);
  });

  test('a stale If-Match answers 412 even when the change would change nothing', async () => {
    const agent = await newAdmin();
    const ticket = await memberTicket(await newMember());
    const { ticket: now } = (await store().detail(actor(agent), ticket.id))!;
    expect(
      await codeOf(store().patch(actor(agent), ticket.id, '1', { priority: now.priority })),
    ).toBe('precondition_failed');
  });

  // P-0641 (rule 10, TRX-425): a ticket on channel `safety` is trust and safety's. Only a reader who
  // also holds `cases.read` in a scope covering it sees it; for anyone else it is absent from the
  // queue (in SQL, before the page's LIMIT) and every route answers 404, as for a missing id.
  const SAFETY_BODY = 'SAFETY REPORT DETAIL';
  /** A website safety report's ticket (as P-0640's job opens one), with its message. */
  const safetyTicket = async (
    local: string,
    options: { memberId?: string; priority?: number; email?: string } = {},
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO support_tickets (user_id, contact_email, channel, subject, status, priority)
      VALUES (${options.memberId ?? null}::uuid,
              ${options.memberId ? null : (options.email ?? `sup.${run}.${local}@example.test`)},
              'safety', 'Safety report', 'pending_agent', ${options.priority ?? 3})
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO support_messages (ticket_id, author_kind, body)
      VALUES (${row!.id}::uuid, 'system', ${SAFETY_BODY})`;
    return row!.id;
  };
  const webFormTicket = async (local: string, email = `sup.${run}.${local}@example.test`) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO support_tickets (contact_email, channel, subject, status)
      VALUES (${email}, 'web_form', 'Website question', 'pending_agent')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const messageCount = async (id: string) =>
    Number(
      (
        await owner<{ n: string }[]>`
          SELECT count(*)::text AS n FROM support_messages WHERE ticket_id = ${id}::uuid`
      )[0]!.n,
    );
  const CASES_GLOBAL: Scope[] = [{ kind: 'global', value: null }];
  const permissionsOf = async (id: string) =>
    (
      await owner<{ key: string }[]>`
        SELECT permission_key AS key FROM admin_audit_log
         WHERE target_type = 'support_tickets' AND target_id = ${id} ORDER BY created_at, id`
    ).map((r) => r.key);

  test('safety: the queue leaves them out without cases.read, before the LIMIT; every page, position and cursor is the one a dataset without them gives', async () => {
    const agent = await newAdmin();
    // The run's own dataset, found by its assignee, so other tests' tickets do not move the pages.
    const holder = await newAdmin('Ada', GLOBAL[0]!, 'admin');
    const web = await webFormTicket('qweb');
    const chat = (await memberTicket(await newMember('NG'))).id;
    // Urgent, so with rule 12's order they would lead every page.
    const safety = [
      await safetyTicket('qs1', { priority: 5 }),
      await safetyTicket('qs2', { priority: 5 }),
    ];
    await owner`UPDATE support_tickets SET assigned_admin_id = ${holder}::uuid
                 WHERE id = ANY(${[web, chat, ...safety]}::uuid[])`;
    const filter = { assigned: holder };
    /** Every page of `limit`, walked by position as the route does; each row with its position. */
    const walk = async (reader: ReturnType<typeof actor>, limit: number) => {
      const pages: { id: string; channel: string; position: string }[][] = [];
      let after: { priority: number; at: string; id: string } | undefined;
      for (;;) {
        const rows = await store().queue(reader, after ? { ...filter, after } : filter, limit);
        const page = rows.slice(0, limit);
        pages.push(page.map(({ id, channel, position }) => ({ id, channel, position })));
        if (rows.length <= limit) return pages;
        const [p, at] = page.at(-1)!.position.split(':');
        after = { priority: Number(p), at: at!, id: page.at(-1)!.id };
      }
    };
    // With cases.read: the safety tickets first, then the others. The two safety tickets share a
    // priority, so the queue orders them by created_at, then id; a uuid_v7 made in the same
    // millisecond does not keep the creation order, so the expected order is read by that key, not
    // by sorting the ids (P-0672).
    const safetyOrder = (
      await owner<{ id: string }[]>`
        SELECT id::text AS id FROM support_tickets WHERE id = ANY(${safety}::uuid[])
         ORDER BY created_at, id`
    ).map((r) => r.id);
    const seen = (await walk(actor(agent, GLOBAL, CASES_GLOBAL), 50)).flat();
    expect(seen.map((t) => t.id)).toEqual([...safetyOrder, web, chat]);
    // Without it, and with cases.read held only where it covers no ticket.
    const outside: Scope[][] = [
      [],
      [{ kind: 'country', value: 'GH' }],
      [{ kind: 'city', value: 'Lagos' }],
      [{ kind: 'queue', value: 'safety_escalation' }],
    ];
    const blind = await walk(actor(agent), 1);
    for (const caseScopes of outside) {
      expect(await walk(actor(agent, GLOBAL, caseScopes), 1)).toEqual(blind);
    }
    expect(blind.flat().map((t) => t.id)).toEqual([web, chat]);
    // A page of one holds a visible ticket, not an empty or short page: the filter runs before the
    // LIMIT. The channel filter finds nothing either.
    expect(blind[0]).toHaveLength(1);
    expect(await store().queue(actor(agent), { ...filter, channel: 'safety' }, 50)).toEqual([]);
    // The same dataset with no safety ticket at all: the same pages, positions and cursors.
    await owner`DELETE FROM support_tickets WHERE id = ANY(${safety}::uuid[])`;
    expect(await walk(actor(agent), 1)).toEqual(blind);
    expect(await walk(actor(agent, GLOBAL, CASES_GLOBAL), 1)).toEqual(blind);
  });

  test('safety: a holder of cases.read opens one, its messages included, and works it', async () => {
    const agent = await newAdmin();
    const id = await safetyTicket('open');
    const reader = actor(agent, GLOBAL, CASES_GLOBAL);
    const detail = (await store().detail(reader, id))!;
    expect(detail.ticket).toMatchObject({ id, channel: 'safety' });
    expect(detail.messages.map((m) => m.body)).toEqual([SAFETY_BODY]);
    expect((await store().reply(reader, id, 'We are looking into this')).author_kind).toBe('agent');
    expect((await store().note(reader, id, 'Checked')).is_internal_note).toBe(true);
    const { version } = (await store().detail(reader, id))!;
    expect((await store().patch(reader, id, version, { priority: 5 })).ticket.priority).toBe(5);
    expect((await audits(id)).map((a) => a.action)).toEqual([
      'support.reply',
      'support.note',
      'support.status.update',
    ]);
    // Each row under the permission a safety ticket needs.
    expect(await permissionsOf(id)).toEqual(['cases.read', 'cases.read', 'cases.read']);
  });

  test('safety: without cases.read every route answers 404 as for a missing id, and writes nothing', async () => {
    const agent = await newAdmin();
    const id = await safetyTicket('hidden');
    const missing = crypto.randomUUID();
    const { version } = (await store().detail(actor(agent, GLOBAL, CASES_GLOBAL), id))!;
    const before = await ticketJson(id);
    const opened: unknown[] = [];
    const recorded: SupportEscalation = {
      open: (_tx, input) => {
        opened.push(input);
        return Promise.resolve({ caseRef: 'SE-1', reopened: false });
      },
    };
    const other = await webFormTicket('hidden-other');
    for (const caseScopes of [[], [{ kind: 'country', value: 'NG' }] as Scope[]]) {
      const reader = actor(agent, GLOBAL, caseScopes);
      for (const target of [id, missing]) {
        expect(await store().detail(reader, target)).toBeNull();
        const codes = [
          await codeOf(store().reply(reader, target, 'Hello')),
          await codeOf(store().note(reader, target, 'Note')),
          await codeOf(store().patch(reader, target, version, { priority: 1 })),
          await codeOf(store().patch(reader, target, version, { assigned_admin_id: agent })),
          await codeOf(store().merge(reader, target, other)),
          await codeOf(store().merge(reader, other, target)),
          await codeOf(store(recorded).escalate(reader, target)),
        ];
        expect(codes).toEqual(Array(codes.length).fill('not_found'));
      }
    }
    expect(opened).toEqual([]);
    expect(await audits(id)).toEqual([]);
    expect(await audits(other)).toEqual([]);
    expect(await messageCount(id)).toBe(1);
    expect(await ticketJson(id)).toEqual(before);
  });

  test('safety: merge never pulls one into a visible ticket of the same contact, nor the reverse, without cases.read; with it, it runs', async () => {
    const agent = await newAdmin();
    const email = `sup.${run}.merge-safety@example.test`;
    const web = await webFormTicket('merge-web', email);
    const safety = await safetyTicket('merge-safety', { email });
    for (const [from, into] of [
      [safety, web],
      [web, safety],
    ] as const) {
      expect(await codeOf(store().merge(actor(agent), from, into))).toBe('not_found');
    }
    expect(await ticketRow(web)).toMatchObject({ merged: null, status: 'pending_agent' });
    expect(await ticketRow(safety)).toMatchObject({ merged: null, status: 'pending_agent' });
    expect([...(await audits(web)), ...(await audits(safety))]).toEqual([]);
    const target = await store().merge(actor(agent, GLOBAL, CASES_GLOBAL), web, safety);
    expect(target).toMatchObject({ id: safety, channel: 'safety' });
    expect(await ticketRow(web)).toMatchObject({ merged: safety, status: 'closed' });
    // Into a safety ticket: the merge is audited under cases.read, not support.tickets.
    expect(await permissionsOf(web)).toEqual(['cases.read']);
    // And the reverse, a safety ticket into a web_form one: cases.read too.
    const backEmail = `sup.${run}.merge-safety-back@example.test`;
    const backWeb = await webFormTicket('merge-back-web', backEmail);
    const backSafety = await safetyTicket('merge-back-safety', { email: backEmail });
    await store().merge(actor(agent, GLOBAL, CASES_GLOBAL), backSafety, backWeb);
    expect(await ticketRow(backSafety)).toMatchObject({ merged: backWeb, status: 'closed' });
    expect(await permissionsOf(backSafety)).toEqual(['cases.read']);
  });

  test('safety: cases.read held out of scope is not held; a country grant covers its own members only', async () => {
    const agent = await newAdmin();
    const ng = await safetyTicket('scope-ng', { memberId: await newMember('NG') });
    const contact = await safetyTicket('scope-contact');
    const sees = async (caseScopes: Scope[]) => {
      const ids = (await store().queue(actor(agent, GLOBAL, caseScopes), {}, 500)).map((t) => t.id);
      return {
        ng:
          ids.includes(ng) && (await store().detail(actor(agent, GLOBAL, caseScopes), ng)) !== null,
        contact:
          ids.includes(contact) &&
          (await store().detail(actor(agent, GLOBAL, caseScopes), contact)) !== null,
      };
    };
    expect(await sees([{ kind: 'country', value: 'NG' }])).toEqual({ ng: true, contact: false });
    expect(await sees([{ kind: 'country', value: 'GH' }])).toEqual({ ng: false, contact: false });
    expect(await sees([{ kind: 'city', value: 'Lagos' }])).toEqual({ ng: false, contact: false });
    expect(await sees([{ kind: 'queue', value: 'safety_escalation' }])).toEqual({
      ng: false,
      contact: false,
    });
    expect(await sees(CASES_GLOBAL)).toEqual({ ng: true, contact: true });
    // A safety ticket is cases.read's alone: support.tickets' scope neither narrows nor opens it,
    // and cases.read opens no other ticket.
    const GH: Scope[] = [{ kind: 'country', value: 'GH' }];
    expect(await store().detail(actor(agent, GH, CASES_GLOBAL), ng)).not.toBeNull();
    expect(await store().detail(actor(agent, GH, []), ng)).toBeNull();
    const chat = (await memberTicket(await newMember('NG'))).id;
    expect(await store().detail(actor(agent, GH, CASES_GLOBAL), chat)).toBeNull();
  });

  test('safety: trust and safety (cases.read, no support.tickets) lists and works safety tickets only; every other ticket is 404', async () => {
    const lead = await newAdmin('Lead', GLOBAL[0]!, 'trust_safety_lead');
    const tns = actor(lead, [], CASES_GLOBAL);
    const email = `sup.${run}.tns@example.test`;
    const [first, second] = [
      await safetyTicket('tns-1', { email }),
      await safetyTicket('tns-2', { email }),
    ];
    const web = await webFormTicket('tns-web', email);
    const chat = (await memberTicket(await newMember('NG'))).id;
    const listed = await store().queue(tns, {}, 500);
    expect(listed.every((t) => t.channel === 'safety')).toBe(true);
    expect(listed.map((t) => t.id)).toEqual(expect.arrayContaining([first, second]));
    expect(await store().queue(tns, { channel: 'web_form' }, 500)).toEqual([]);
    // Opens one and acts on it: reply, note, patch, assign to themself, escalate.
    expect((await store().detail(tns, first))!.messages.map((m) => m.body)).toEqual([SAFETY_BODY]);
    await store().reply(tns, first, 'We are on it');
    await store().note(tns, first, 'Seen');
    const { version } = (await store().detail(tns, first))!;
    const changed = await store().patch(tns, first, version, {
      priority: 5,
      assigned_admin_id: lead,
    });
    expect(changed.ticket).toMatchObject({ priority: 5, assigned_admin_id: lead });
    const opened: unknown[] = [];
    const recorded: SupportEscalation = {
      open: (_tx, input) => {
        opened.push(input);
        return Promise.resolve({ caseRef: 'SE-2', reopened: false });
      },
    };
    expect(await store(recorded).escalate(tns, first)).toEqual({ case_ref: 'SE-2' });
    expect(await permissionsOf(first)).toEqual(Array(5).fill('cases.read'));
    // Merge: between two safety tickets of the same contact, yes; with a ticket it cannot see, 404.
    for (const [from, into] of [
      [second, web],
      [web, second],
    ] as const) {
      expect(await codeOf(store().merge(tns, from, into))).toBe('not_found');
    }
    expect((await store().merge(tns, second, first)).id).toBe(first);
    // A web_form and a member's ticket: 404 on every route, exactly as a missing id; no write.
    const before = [await ticketJson(web), await ticketJson(chat)];
    for (const target of [web, chat, crypto.randomUUID()]) {
      expect(await store().detail(tns, target)).toBeNull();
      const codes = [
        await codeOf(store().reply(tns, target, 'Hello')),
        await codeOf(store().note(tns, target, 'Note')),
        await codeOf(store().patch(tns, target, version, { priority: 1 })),
        await codeOf(store().merge(tns, target, first)),
        await codeOf(store(recorded).escalate(tns, target)),
      ];
      expect(codes).toEqual(Array(codes.length).fill('not_found'));
    }
    expect(opened).toHaveLength(1);
    expect([await ticketJson(web), await ticketJson(chat)]).toEqual(before);
    expect([...(await audits(web)), ...(await audits(chat))]).toEqual([]);
  });

  test('safety: a support agent without cases.read sees no safety ticket; an admin with both sees every kind', async () => {
    const agent = await newAdmin();
    const ids = [
      await safetyTicket('kinds-safety'),
      await webFormTicket('kinds-web'),
      (await memberTicket(await newMember('NG'))).id,
    ];
    const seen = async (scopes: Scope[], caseScopes: Scope[]) => {
      const listed = (await store().queue(actor(agent, scopes, caseScopes), {}, 500)).map(
        (t) => t.id,
      );
      const opened = await Promise.all(
        ids.map(
          async (id) => (await store().detail(actor(agent, scopes, caseScopes), id)) !== null,
        ),
      );
      return ids.map((id, i) => listed.includes(id) && opened[i]);
    };
    expect(await seen(GLOBAL, [])).toEqual([false, true, true]);
    expect(await seen([], CASES_GLOBAL)).toEqual([true, false, false]);
    expect(await seen(GLOBAL, CASES_GLOBAL)).toEqual([true, true, true]);
    expect(await seen([], [])).toEqual([false, false, false]);
  });

  test('safety: the assignee must hold cases.read covering it, with or without support.tickets; the reassigner sends it back to the queue otherwise', async () => {
    const agent = await newAdmin();
    const [supportOnly, both, lead, ghLead] = [
      await newAdmin('Tobi'),
      await newAdmin('Ada', GLOBAL[0]!, 'admin'),
      await newAdmin('Lead', GLOBAL[0]!, 'trust_safety_lead'),
      await newAdmin('Kofi', { kind: 'country', value: 'GH' }, 'trust_safety_lead'),
    ];
    const id = await safetyTicket('assign');
    const reader = actor(agent, GLOBAL, CASES_GLOBAL);
    const { version } = (await store().detail(reader, id))!;
    expect(
      await codeOf(store().patch(reader, id, version, { assigned_admin_id: supportOnly })),
    ).toBe('validation');
    expect((await ticketRow(id)).assigned).toBeNull();
    // A contact's safety ticket is global-only: a GH trust-and-safety lead does not cover it.
    expect(await codeOf(store().patch(reader, id, version, { assigned_admin_id: ghLead }))).toBe(
      'validation',
    );
    // A trust-and-safety lead (cases.read, no support.tickets) qualifies; so does an admin.
    const toLead = await store().patch(reader, id, version, { assigned_admin_id: lead });
    expect((await ticketRow(id)).assigned).toBe(lead);
    await store().patch(reader, id, toLead.version, { assigned_admin_id: both });
    expect((await ticketRow(id)).assigned).toBe(both);
    // Another channel is as before: the support-only admin may take it, the lead may not.
    const web = await webFormTicket('assign-web');
    const w = (await store().detail(reader, web))!;
    expect(await codeOf(store().patch(reader, web, w.version, { assigned_admin_id: lead }))).toBe(
      'validation',
    );
    await store().patch(reader, web, w.version, { assigned_admin_id: supportOnly });
    expect((await ticketRow(web)).assigned).toBe(supportOnly);
    await owner`UPDATE support_tickets SET assigned_admin_id = ${both}::uuid
                 WHERE id = ANY(${[id, web]}::uuid[])`;
    const moved = await withAdminTx(admin, (tx) =>
      supportTicketReassigner.reassign(tx, {
        adminId: both,
        reassignTo: supportOnly,
        approvalId: crypto.randomUUID(),
      }),
    );
    expect(moved).toBe(2);
    expect((await ticketRow(id)).assigned).toBeNull();
    expect((await ticketRow(web)).assigned).toBe(supportOnly);
    // To the lead: the safety ticket goes to them, the web_form ticket back to the queue.
    await owner`UPDATE support_tickets SET assigned_admin_id = ${both}::uuid
                 WHERE id = ANY(${[id, web]}::uuid[])`;
    await withAdminTx(admin, (tx) =>
      supportTicketReassigner.reassign(tx, {
        adminId: both,
        reassignTo: lead,
        approvalId: crypto.randomUUID(),
      }),
    );
    expect((await ticketRow(id)).assigned).toBe(lead);
    expect((await ticketRow(web)).assigned).toBeNull();
  });
  // P-1202 (TRX-976; GAP-MOD14-61): the staff inbox's events on the admin stream, through the real
  // event builder over a hub that records what it is given.
  test('P-1202: the admin stream gets support.message.new, support.ticket.assigned and queue.counts after each write, under the ticket’s permission and scope (P-1236), ids only', async () => {
    const published: { type: string; data: unknown; permission: string; scope?: unknown }[] = [];
    let failing = false;
    const warned: string[] = [];
    const logger = { warn: (message: string) => void warned.push(message) };
    const hub = {
      publishToAll: (event: (typeof published)[number]) => {
        if (failing) return Promise.reject(new Error('relay down'));
        published.push(event);
        return Promise.resolve();
      },
    };
    const events = supportStreamEvents(hub, logger);
    const inbox = postgresAdminSupportStore(admin, { announcer, events });
    const memberSide = withSupportStreamEvents(
      postgresSupportStore(member),
      events,
      postgresSupportEventTicket(admin),
      logger,
    );
    const take = () => published.splice(0).map((e) => ({ ...e }));
    const NG = { rule: 'tickets', country: 'NG' };
    const agent = await newAdmin('Tobi');
    const other = await newAdmin('Ada');
    const m = await newMember('NG');

    // The member opens a ticket and writes again: their message, and the queue moved.
    const opened = await memberSide.open(m, { clientId: crypto.randomUUID(), body: 'SECRET ONE' });
    const t = opened.ticket.id;
    expect(take()).toEqual([
      {
        type: 'support.message.new',
        data: { ticket_id: t, message_id: opened.message.id, kind: 'member' },
        permission: 'support.tickets',
        scope: NG,
      },
      {
        type: 'queue.counts',
        data: { queue: 'support' },
        permission: 'support.tickets',
        scope: NG,
      },
    ]);
    const again = await memberSide.reply(m, t, {
      clientId: crypto.randomUUID(),
      body: 'SECRET TWO',
    });
    expect(take().map((e) => [e.type, e.data])).toEqual([
      ['support.message.new', { ticket_id: t, message_id: again.id, kind: 'member' }],
      ['queue.counts', { queue: 'support' }],
    ]);

    // An agent's reply: the ticket now waits for the member, so the queue moved too; a second
    // reply leaves the status as it is.
    const reply = await inbox.reply(actor(agent), t, 'SECRET THREE');
    expect(take().map((e) => [e.type, e.data])).toEqual([
      ['support.message.new', { ticket_id: t, message_id: reply.id, kind: 'agent' }],
      ['queue.counts', { queue: 'support' }],
    ]);
    const second = await inbox.reply(actor(agent), t, 'SECRET FOUR');
    expect(take().map((e) => [e.type, e.data])).toEqual([
      ['support.message.new', { ticket_id: t, message_id: second.id, kind: 'agent' }],
    ]);
    // A note: to the ticket's permission holders only, as every support event.
    const note = await inbox.note(actor(agent), t, 'SECRET FIVE');
    expect(take()).toEqual([
      {
        type: 'support.message.new',
        data: { ticket_id: t, message_id: note.id, kind: 'note' },
        permission: 'support.tickets',
        scope: NG,
      },
    ]);

    // Patch: the assignee and the status each say so; a priority alone sends nothing.
    let { version } = (await inbox.detail(actor(agent), t))!;
    ({ version } = await inbox.patch(actor(agent), t, version, { priority: 4 }));
    expect(take()).toEqual([]);
    ({ version } = await inbox.patch(actor(agent), t, version, { assigned_admin_id: other }));
    expect(take().map((e) => [e.type, e.data])).toEqual([
      ['support.ticket.assigned', { ticket_id: t, assignee_admin_id: other }],
    ]);
    await inbox.patch(actor(agent), t, version, { assigned_admin_id: null, status: 'solved' });
    expect(take().map((e) => [e.type, e.data])).toEqual([
      ['support.ticket.assigned', { ticket_id: t, assignee_admin_id: null }],
      ['queue.counts', { queue: 'support' }],
    ]);

    // Merge: the source closes.
    const next = await memberTicket(m, 'Another question');
    take();
    await inbox.merge(actor(agent), t, next.id);
    expect(take().map((e) => [e.type, e.data])).toEqual([['queue.counts', { queue: 'support' }]]);

    // A contact's ticket has no country; a safety ticket goes to cases.read.
    const contact = await contactTicket('p1202');
    await inbox.reply(actor(agent), contact, 'SECRET SIX');
    expect(take().map((e) => [e.permission, e.scope])).toEqual([
      ['support.tickets', { rule: 'tickets' }],
      ['support.tickets', { rule: 'tickets' }],
    ]);
    const safety = await safetyTicket('open');
    await inbox.note(actor(agent, GLOBAL, CASES_GLOBAL), safety, 'SECRET SEVEN');
    expect(take().map((e) => [e.type, e.permission])).toEqual([
      ['support.message.new', 'cases.read'],
    ]);

    // Never a message's text.
    // (Each `take()` above emptied the list; the bodies were checked as they went by.)
    expect(JSON.stringify(published)).not.toContain('SECRET');

    // A relay that fails is logged and never fails the write.
    failing = true;
    const kept = await inbox.reply(actor(agent), next.id, 'SECRET EIGHT');
    expect(kept.author_kind).toBe('agent');
    const late = await memberSide.reply(m, next.id, { clientId: crypto.randomUUID(), body: 'x' });
    expect(late.author_kind).toBe('member');
    expect(warned.length).toBeGreaterThanOrEqual(2);
    expect(warned.every((w) => w === 'support admin event not published')).toBe(true);
  });
});
