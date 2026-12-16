import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { AuditContext, Scope } from '../admin-access';
import {
  postgresAdminSupportStore,
  postgresSupportStore,
  supportTicketReassigner,
  type AgentReply,
  type SupportEscalation,
} from './index';

// MOD-14-API-03 (P-0546; ADM A27; rules 2, 4, 5, 7–12; TRX-331) on PostgreSQL, as the admin API:
// the queue in rule 12's order within scope (a ticket follows its member's country; a contact's
// is global-only); replies as the display name, setting the first response and the status, the
// member told; notes never on the member's side; patch with If-Match; merge; escalate through its
// port (503 unwired); the reassigner. Each write's audit row is checked.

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
    if (users.length > 0) {
      await owner`DELETE FROM support_client_ids WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM support_tickets WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner`DELETE FROM support_tickets WHERE contact_email LIKE ${`sup.${run}.%`}`;
    await owner.end();
    await admin.close();
    await member.close();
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
      INSERT INTO users (email, country) VALUES (${`sup.${run}.m${users.length}@example.test`}, ${country})
      RETURNING id::text AS id`;
    users.push(row!.id);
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
  const actor = (adminId: string, scopes: Scope[] = GLOBAL) => ({
    adminId,
    scopes,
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

  test('escalate: 503 and nothing written until the case path is wired; with a port, audited', async () => {
    const agent = await newAdmin();
    const memberId = await newMember();
    const ticket = await memberTicket(memberId);
    expect(await codeOf(store().escalate(actor(agent), ticket.id))).toBe('dependency_unavailable');
    expect(await audits(ticket.id)).toEqual([]);
    const opened: unknown[] = [];
    const wired: SupportEscalation = {
      open: (_tx, input) => {
        opened.push(input);
        return Promise.resolve({ caseRef: 'SE-301' });
      },
    };
    expect(await store(wired).escalate(actor(agent), ticket.id)).toEqual({ case_ref: 'SE-301' });
    expect(opened).toEqual([{ ticketId: ticket.id, memberId: memberId }]);
    expect(await audits(ticket.id)).toEqual([
      { action: 'support.escalate', after: { case_ref: 'SE-301' } },
    ]);
  });

  test('scope: a country admin sees their country’s tickets; a ticket follows its member; a contact is global-only', async () => {
    const agent = await newAdmin();
    const ng = await newMember('NG');
    const ticket = await memberTicket(ng);
    const contact = await contactTicket();
    const NG: Scope[] = [{ kind: 'country', value: 'NG' }];
    const GH: Scope[] = [{ kind: 'country', value: 'GH' }];
    const ids = async (scopes: Scope[]) =>
      (await store().queue({ adminId: agent, scopes }, {}, 500)).map((t) => t.id);
    expect(await ids(NG)).toContain(ticket.id);
    expect(await ids(NG)).not.toContain(contact);
    expect(await ids(GH)).not.toContain(ticket.id);
    expect(await ids(GLOBAL)).toEqual(expect.arrayContaining([ticket.id, contact]));
    expect(await store().detail({ adminId: agent, scopes: GH }, ticket.id)).toBeNull();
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
    const q = (filter = {}, limit = 50) =>
      store().queue({ adminId: agent, scopes: KE }, filter, limit);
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
});
