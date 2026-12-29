import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, enqueueNotification, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createLogger } from '../../platform/logger';
import { createSupportReplyAnnouncer, n30CollapseKey, postgresSupportStore } from './index';

// MOD-14-API-02 (P-0544; rules 4–8; TRX-329) on PostgreSQL, as the member API: a ticket opened or
// reused, its client id honoured, its first-reply target set (rule 4); every ticket route refusing
// another member's ticket with 404 (rule 6); internal notes in no member answer (rule 5); the agent
// by their support-facing name only (rule 7); the status moves (rule 8), with a solved ticket
// reopening and a closed or merged one refused; read marks; feedback once per client id; and the
// member side of an agent's reply (one collapsed N30 row; an event with no text); and a ticket
// opened from a help article marking the member's own "No" on it as followed by a chat (P-1208,
// GAP-MOD14-63). The owner writes the agent's side and removes everything afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl || !adminUrl)('support on PostgreSQL', () => {
  let database: Database;
  let admin: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  const articles: string[] = [];
  let category = 0;
  let agent = '';
  const AGENT_EMAIL = `agent.${run}@1minit.com`;
  const AGENT_REAL_NAME = `Real Name ${run}`;

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${AGENT_EMAIL}, ${AGENT_REAL_NAME}, 'Tobi', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    agent = a!.id;
  });

  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM notifications WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM support_client_ids WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM feedback WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM support_tickets WHERE user_id = ANY(${users}::uuid[])`;
    }
    if (articles.length > 0) {
      await owner`DELETE FROM support_tickets WHERE help_article_id = ANY(${articles}::uuid[])`;
      await owner`DELETE FROM help_article_votes WHERE article_id = ANY(${articles}::uuid[])`;
      // Clean-up only, as the help suite does: past the content triggers.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM help_articles WHERE id = ANY(${articles}::uuid[])`;
      });
    }
    if (category > 0) await owner`DELETE FROM help_categories WHERE id = ${category}`;
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await owner.end();
    await database.close();
    await admin.close();
  });

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`sup.${run}.${users.length}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };
  const id = () => crypto.randomUUID();
  const status = async (ticket: string) =>
    (
      await owner<
        { s: string }[]
      >`SELECT status::text AS s FROM support_tickets WHERE id = ${ticket}::uuid`
    )[0]!.s;
  const agentWrites = async (ticket: string, body: string, note = false) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO support_messages (ticket_id, author_kind, author_admin_id, body, is_internal_note)
      VALUES (${ticket}::uuid, 'agent', ${agent}::uuid, ${body}, ${note}) RETURNING id::text AS id`;
    return row!.id;
  };
  /** A draft help article (a ticket names any article; the vote rows are the owner's). */
  const helpArticle = async () => {
    if (category === 0) {
      const [c] = await owner<{ id: number }[]>`
        INSERT INTO help_categories (key, title_key, icon, sort)
        VALUES (${`s_${run}`}, 'help.test', 'info', 9) RETURNING id`;
      category = c!.id;
    }
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO help_articles (category_id, slug, locale, title)
      VALUES (${category}, ${`s-${run}-${articles.length}`}, 'en', 'A help article')
      RETURNING id::text AS id`;
    articles.push(row!.id);
    return row!.id;
  };
  const vote = async (article: string, user: string, helpful: boolean) => {
    await owner`
      INSERT INTO help_article_votes (article_id, user_id, helpful)
      VALUES (${article}::uuid, ${user}::uuid, ${helpful})`;
  };
  /** [member, helpful, opened_chat] */
  type Vote = [string | null, boolean, boolean];
  /** Every vote on the article, by member. */
  const votes = async (article: string) =>
    (
      await owner<{ user_id: string | null; helpful: boolean; opened_chat: boolean }[]>`
        SELECT user_id::text AS user_id, helpful, opened_chat FROM help_article_votes
         WHERE article_id = ${article}::uuid ORDER BY user_id`
    ).map((v): Vote => [v.user_id, v.helpful, v.opened_chat]);
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'error',
    );

  test('open: a new ticket with its first-reply target (rule 4); a repeat answers the original; the open one is reused', async () => {
    const store = postgresSupportStore(database);
    const a = await member();
    const first = id();
    const opened = await store.open(a, {
      clientId: first,
      body: 'I cannot pay',
      topicKey: 'billing',
    });
    expect(opened.reused).toBe(false);
    expect(opened.ticket).toMatchObject({
      channel: 'in_app_chat',
      status: 'pending_agent',
      topic_key: 'billing',
      unread: 0,
    });
    expect(opened.ticket.public_ref).toMatch(/^S-\d+$/);
    expect(opened.message).toMatchObject({
      author_kind: 'member',
      body: 'I cannot pay',
      agent_display_name: null,
    });
    const [due] = await owner<{ hours: number }[]>`
      SELECT round(extract(epoch FROM reply_due_at - created_at) / 3600)::int AS hours
        FROM support_tickets WHERE id = ${opened.ticket.id}::uuid`;
    expect(due!.hours).toBe(2);
    const again = await store.open(a, { clientId: first, body: 'I cannot pay' });
    expect(again.ticket.id).toBe(opened.ticket.id);
    expect(again.message.id).toBe(opened.message.id);
    const reused = await store.open(a, { clientId: id(), body: 'Still stuck' });
    expect(reused).toMatchObject({ reused: true, ticket: { id: opened.ticket.id } });
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM support_messages WHERE ticket_id = ${opened.ticket.id}::uuid`;
    expect(count!.n).toBe(2);
    // The same client id for another kind of write.
    expect(await codeOf(store.reply(a, opened.ticket.id, { clientId: first, body: 'x' }))).toBe(
      'idempotency_key_reused',
    );
    // An unknown help article on a new ticket (an open ticket ignores it).
    const fresh = await member();
    expect(
      await codeOf(store.open(fresh, { clientId: id(), body: 'x', helpArticleId: id() })),
    ).toBe('validation');
  });

  test('P-1201: a ticket cannot name a staff help article (refused as a missing one); a member article is kept', async () => {
    const store = postgresSupportStore(database);
    const [category] = await owner<{ id: number }[]>`
      SELECT id::int AS id FROM help_categories ORDER BY sort, id LIMIT 1`;
    const article = async (audience: 'member' | 'staff') =>
      (
        await owner<{ id: string }[]>`
          INSERT INTO help_articles (category_id, slug, locale, title, audience)
          VALUES (${category!.id}::smallint, ${`t-${run}-${audience}`}, 'en', 'Synthetic', ${audience})
          RETURNING id::text AS id`
      )[0]!.id;
    const staff = await article('staff');
    const forMembers = await article('member');
    try {
      const a = await member();
      expect(await codeOf(store.open(a, { clientId: id(), body: 'x', helpArticleId: staff }))).toBe(
        'validation',
      );
      const [none] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM support_tickets WHERE user_id = ${a}::uuid`;
      expect(none!.n).toBe(0);
      const opened = await store.open(a, { clientId: id(), body: 'x', helpArticleId: forMembers });
      expect(opened.ticket.help_article_id).toBe(forMembers);
    } finally {
      await owner`DELETE FROM support_tickets WHERE help_article_id IN (${staff}::uuid, ${forMembers}::uuid)`;
      await owner`DELETE FROM help_articles WHERE id IN (${staff}::uuid, ${forMembers}::uuid)`;
    }
  });

  test('rule 6: every ticket route answers 404 for another member’s ticket', async () => {
    const store = postgresSupportStore(database);
    const [a, b] = [await member(), await member()];
    const { ticket } = await store.open(a, { clientId: id(), body: 'Mine' });
    expect(await codeOf(store.messages(b, ticket.id, undefined, 50))).toBe('not_found');
    expect(await codeOf(store.reply(b, ticket.id, { clientId: id(), body: 'Not mine' }))).toBe(
      'not_found',
    );
    // Refused by the reply itself, not only by the read after it: nothing was written.
    const [written] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM support_messages WHERE ticket_id = ${ticket.id}::uuid`;
    expect(written!.n).toBe(1);
    expect(await codeOf(store.markRead(b, ticket.id))).toBe('not_found');
    expect((await store.tickets(b, undefined, 25)).map((t) => t.id)).not.toContain(ticket.id);
    expect((await store.tickets(a, undefined, 25)).map((t) => t.id)).toContain(ticket.id);
    expect(await codeOf(store.messages(a, id(), undefined, 50))).toBe('not_found');
  });

  test('rules 5 and 7: notes never reach the member; the agent shows by display name only', async () => {
    const store = postgresSupportStore(database);
    const a = await member();
    const { ticket } = await store.open(a, { clientId: id(), body: 'Help' });
    await agentWrites(ticket.id, 'Hello, how can I help?');
    await agentWrites(ticket.id, 'STAFF ONLY: check the refund', true);
    const page = await store.messages(a, ticket.id, undefined, 50);
    expect(page.map((m) => [m.author_kind, m.agent_display_name, m.body])).toEqual([
      ['agent', 'Tobi', 'Hello, how can I help?'],
      ['member', null, 'Help'],
    ]);
    const everything = JSON.stringify([page, await store.tickets(a, undefined, 25)]);
    for (const hidden of ['STAFF ONLY', AGENT_EMAIL, AGENT_REAL_NAME]) {
      expect(everything).not.toContain(hidden);
    }
    // Directly under row security, too.
    const direct = await database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_id', ${a}, true)`);
      return tx.execute(
        sql`SELECT body FROM support_messages WHERE ticket_id = ${ticket.id}::uuid`,
      );
    });
    expect(JSON.stringify(direct)).not.toContain('STAFF ONLY');
    expect((await store.tickets(a, undefined, 25)).find((t) => t.id === ticket.id)?.unread).toBe(1);
  });

  test('rule 8: a reply waits for the agent; solved reopens; closed or merged answers ticket_closed', async () => {
    const store = postgresSupportStore(database);
    const a = await member();
    const { ticket } = await store.open(a, { clientId: id(), body: 'One' });
    await owner`UPDATE support_tickets SET status = 'pending_member' WHERE id = ${ticket.id}::uuid`;
    const reply = id();
    const message = await store.reply(a, ticket.id, {
      clientId: reply,
      body: 'Two',
      quickTopic: 'payments',
    });
    expect(message).toMatchObject({ body: 'Two', quick_topic: 'payments', author_kind: 'member' });
    expect(await status(ticket.id)).toBe('pending_agent');
    expect((await store.reply(a, ticket.id, { clientId: reply, body: 'Two' })).id).toBe(message.id);
    await owner`UPDATE support_tickets SET status = 'solved', solved_at = now() WHERE id = ${ticket.id}::uuid`;
    await store.reply(a, ticket.id, { clientId: id(), body: 'Back again' });
    expect(await status(ticket.id)).toBe('pending_agent');
    // Solved again: opening is a new ticket, never the solved one.
    await owner`UPDATE support_tickets SET status = 'solved' WHERE id = ${ticket.id}::uuid`;
    const fresh = await store.open(a, { clientId: id(), body: 'A new question' });
    expect(fresh.ticket.id).not.toBe(ticket.id);
    expect(fresh.reused).toBe(false);
    // An open one waiting for the member is reused, and goes back to the agent.
    await owner`UPDATE support_tickets SET status = 'pending_member' WHERE id = ${fresh.ticket.id}::uuid`;
    const again = await store.open(a, { clientId: id(), body: 'More detail' });
    expect(again).toMatchObject({ reused: true, ticket: { id: fresh.ticket.id } });
    expect(await status(fresh.ticket.id)).toBe('pending_agent');
    await owner`UPDATE support_tickets SET status = 'closed' WHERE id = ${fresh.ticket.id}::uuid`;
    await owner`UPDATE support_tickets SET status = 'closed' WHERE id = ${ticket.id}::uuid`;
    expect(await codeOf(store.reply(a, ticket.id, { clientId: id(), body: 'Closed?' }))).toBe(
      'ticket_closed',
    );
    // A closed ticket is not reused: a new one opens.
    const next = await store.open(a, { clientId: id(), body: 'New question' });
    expect(next.ticket.id).not.toBe(ticket.id);
    expect(next.reused).toBe(false);
    await owner`UPDATE support_tickets SET merged_into_id = ${ticket.id}::uuid WHERE id = ${next.ticket.id}::uuid`;
    expect(await codeOf(store.reply(a, next.ticket.id, { clientId: id(), body: 'Merged?' }))).toBe(
      'ticket_closed',
    );
  });

  test('read marks: the agent’s replies, never a note or the member’s own; messages page by cursor', async () => {
    const store = postgresSupportStore(database);
    const a = await member();
    const { ticket } = await store.open(a, { clientId: id(), body: 'First' });
    const reply = await agentWrites(ticket.id, 'Reply');
    const note = await agentWrites(ticket.id, 'Note', true);
    await store.markRead(a, ticket.id);
    const marks = await owner<{ id: string; read: boolean }[]>`
      SELECT id::text AS id, read_by_member_at IS NOT NULL AS read FROM support_messages
       WHERE ticket_id = ${ticket.id}::uuid`;
    const read = Object.fromEntries(marks.map((m) => [m.id, m.read]));
    expect(read[reply]).toBe(true);
    expect(read[note]).toBe(false);
    expect(Object.values(read).filter(Boolean)).toHaveLength(1);
    expect((await store.tickets(a, undefined, 25)).find((t) => t.id === ticket.id)?.unread).toBe(0);
    const firstPage = await store.messages(a, ticket.id, undefined, 1);
    expect(firstPage).toHaveLength(2);
    const after = { at: firstPage[0]!.position, id: firstPage[0]!.id };
    const rest = await store.messages(a, ticket.id, after, 50);
    expect(rest.map((m) => m.body)).toEqual(['First']);
  });

  test('feedback: once per client id; another kind under the id answers 409', async () => {
    const store = postgresSupportStore(database);
    const a = await member();
    const cid = id();
    await store.feedback(a, {
      clientId: cid,
      rating: 4,
      text: 'Nice',
      screenCode: 'H1',
      platform: 'android',
      appVersion: '1.2.0',
    });
    await store.feedback(a, { clientId: cid, rating: 4 });
    const rows = await owner<{ rating: number; platform: string }[]>`
      SELECT rating::int AS rating, platform::text AS platform FROM feedback WHERE user_id = ${a}::uuid`;
    expect(rows.map((r) => ({ ...r }))).toEqual([{ rating: 4, platform: 'android' }]);
    expect(await codeOf(store.open(a, { clientId: cid, body: 'x' }))).toBe(
      'idempotency_key_reused',
    );
  });

  test('an agent reply for the member: one collapsed N30 row, and an event with no text', async () => {
    const a = await member();
    const { ticket } = await postgresSupportStore(database).open(a, { clientId: id(), body: 'Hi' });
    const published: unknown[] = [];
    const announcer = createSupportReplyAnnouncer({
      outbox: { enqueue: (tx, n) => enqueueNotification(tx, n) },
      publish: (memberId, frame) => {
        published.push([memberId, frame]);
        return Promise.resolve();
      },
      logger: createLogger('error'),
    });
    const reply = {
      memberId: a,
      ticketId: ticket.id,
      messageId: await agentWrites(ticket.id, 'Reply text'),
      agentDisplayName: 'Tobi',
      createdAt: '2026-12-15T10:00:00.000Z',
    };
    await admin.db.transaction((tx) => announcer.inTransaction(tx, reply));
    await announcer.afterCommit(reply);
    const rows = await owner<{ template: string; collapse: string }[]>`
      SELECT template_code AS template, collapse_key AS collapse FROM notifications
       WHERE user_id = ${a}::uuid`;
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.every((r) => r.template === 'N30' && r.collapse === n30CollapseKey(ticket.id)),
    ).toBe(true);
    // One key per ticket, named after it.
    expect(n30CollapseKey(ticket.id)).toBe(`support.reply:${ticket.id}`);
    expect(n30CollapseKey(crypto.randomUUID())).not.toBe(n30CollapseKey(ticket.id));
    expect(published).toEqual([
      [
        a,
        {
          type: 'support.message.new',
          data: {
            ticket_id: ticket.id,
            message_id: reply.messageId,
            agent_display_name: 'Tobi',
            created_at: '2026-12-15T10:00:00.000Z',
          },
        },
      ],
    ]);
    expect(JSON.stringify(published)).not.toContain('Reply text');
    // A failed publish never fails the reply.
    const failing = createSupportReplyAnnouncer({
      outbox: { enqueue: () => Promise.reject(new Error('unused')) },
      publish: () => Promise.reject(new Error('relay down')),
      logger: createLogger('error'),
    });
    expect(await failing.afterCommit(reply)).toBeUndefined();
  });

  test('GAP-MOD14-63: a chat opened from an article, on a new or a reused ticket, marks the member’s own No on that article, nothing else', async () => {
    const store = postgresSupportStore(database);
    const [x, y] = [await helpArticle(), await helpArticle()];
    const [a, b, c, d, f] = [
      await member(),
      await member(),
      await member(),
      await member(),
      await member(),
    ];
    await vote(x, a, false); // a: No on x, opens chat from x: marked
    await vote(y, a, false); // a: No on y, later reuses x's ticket from y: marked
    await vote(x, b, false); // b: No on x, opens a chat only at the end
    await vote(x, c, true); // c: Yes on x, opens chat from x: a Yes is never marked
    await vote(x, d, false); // d: No on x, first a chat with no article, then reused from x
    await vote(y, d, false); // d: No on y, never a chat from y: untouched
    const before = { x: await votes(x), y: await votes(y) };
    expect([...before.x, ...before.y].every(([, , chat]) => chat === false)).toBe(true);
    const mark = (rows: Vote[], ...who: string[]) =>
      rows.map(([user, helpful, chat]): Vote => [
        user,
        helpful,
        who.includes(user ?? '') ? true : chat,
      ]);

    // A new ticket from x: a's No on x only.
    const cid = id();
    const opened = await store.open(a, { clientId: cid, body: 'Still stuck', helpArticleId: x });
    expect(opened).toMatchObject({ reused: false, ticket: { help_article_id: x } });
    await store.open(c, { clientId: id(), body: 'Question', helpArticleId: x });
    const none = await store.open(d, { clientId: id(), body: 'Question' });
    expect(none).toMatchObject({ reused: false, ticket: { help_article_id: null } });
    expect(await votes(x)).toEqual(mark(before.x, a));
    expect(await votes(y)).toEqual(before.y);

    // A repeat of the same open changes nothing more.
    const again = await store.open(a, { clientId: cid, body: 'Still stuck', helpArticleId: x });
    expect(again.ticket.id).toBe(opened.ticket.id);
    expect(await votes(x)).toEqual(mark(before.x, a));
    expect(await votes(y)).toEqual(before.y);

    // A reused open ticket (opened with no article) from x: d's No on x is marked; the ticket
    // keeps no article; d's No on y stays as it was.
    const reused = await store.open(d, { clientId: id(), body: 'More', helpArticleId: x });
    expect(reused).toMatchObject({
      reused: true,
      ticket: { id: none.ticket.id, help_article_id: null },
    });
    expect(await votes(x)).toEqual(mark(before.x, a, d));
    expect(await votes(y)).toEqual(before.y);

    // A reused ticket opened from x, the request from y: the request's article counts, not the
    // ticket's. a's No on y is marked; the ticket still names x.
    const fromY = await store.open(a, { clientId: id(), body: 'Another one', helpArticleId: y });
    expect(fromY).toMatchObject({
      reused: true,
      ticket: { id: opened.ticket.id, help_article_id: x },
    });
    expect(await votes(y)).toEqual(mark(before.y, a));
    expect(await votes(x)).toEqual(mark(before.x, a, d));

    // A reused request with no article marks nothing, even when the ticket names one: f opens from
    // x before voting, answers No on x, then writes again with no article.
    const fromX = await store.open(f, { clientId: id(), body: 'Help', helpArticleId: x });
    await vote(x, f, false);
    const plain = await store.open(f, { clientId: id(), body: 'Still here' });
    expect(plain).toMatchObject({
      reused: true,
      ticket: { id: fromX.ticket.id, help_article_id: x },
    });
    const withF = await votes(x);
    expect(withF.find(([user]) => user === f)).toEqual([f, false, false]);

    // A reused request naming an article that does not exist: the article is not stored on a
    // reused ticket, so it is not refused, and there is no vote to mark.
    const unknown = await store.open(f, { clientId: id(), body: 'Again', helpArticleId: id() });
    expect(unknown).toMatchObject({ reused: true, ticket: { id: fromX.ticket.id } });
    expect(await votes(x)).toEqual(withF);
    expect(await votes(y)).toEqual(mark(before.y, a));

    // A contact's ticket (web form, no member) naming the article marks nothing.
    await owner`
      INSERT INTO support_tickets (contact_email, channel, subject, help_article_id)
      VALUES (${`contact.${run}@example.test`}, 'web_form', 'Help', ${x}::uuid)`;
    expect(await votes(x)).toEqual(withF);

    // b's No only once b opens a chat from x; a member with no vote on the article opens fine.
    await store.open(b, { clientId: id(), body: 'Help', helpArticleId: x });
    const e = await member();
    expect((await store.open(e, { clientId: id(), body: 'Help', helpArticleId: y })).reused).toBe(
      false,
    );
    expect(await votes(x)).toEqual(mark(withF, b));
    expect(await votes(y)).toEqual(mark(before.y, a));
  });
});
