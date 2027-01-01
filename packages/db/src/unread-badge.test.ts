import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import { withMemberTx, withWorkerTx } from './transactions';
import { pushBadgeCount, unreadActivitySql, unreadChatsSql } from './unread-badge';

// P-1385 (TRX-017, GAP-STD18-03): the push badge is `chats + activity`, each counted as the app's
// own `GET /v1/me` counts it: a conversation with unread messages that is hidden, archived or
// closed does not count, a muted one does; a read inbox row does not count. The due in-app rows
// not yet in the inbox count (a template's push is sent before its in-app row); later, sent and
// push rows do not. The member's own count (row-level security) and the worker's agree.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);

describe.skipIf(!ready)('the unread counts and the push badge (P-1385)', () => {
  let member: Database;
  let worker: Database;
  let owner: postgres.Sql;
  let template: string;
  const made: string[] = [];

  beforeAll(async () => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(urls.migration!, { max: 1, onnotice: () => {} });
    const [row] = await owner<{ code: string }[]>`
      SELECT code FROM notification_templates ORDER BY code LIMIT 1`;
    template = row!.code;
  });
  afterAll(async () => {
    if (made.length > 0) await owner`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    await owner.end();
    await Promise.all([member.close(), worker.close()]);
  });

  const newMember = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, role, is_verified, verified_at)
      VALUES (${`p1385-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };
  /** A conversation of `me` with a new member, `unread` messages unread by `me`. */
  const chat = async (
    me: string,
    unread: number,
    over: { hidden?: boolean; archived?: boolean; closed?: boolean; muted?: boolean } = {},
  ) => {
    const other = await newMember();
    const [a, b] = me < other ? [me, other] : [other, me];
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, last_message_at)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid,
              ${over.closed ? 'closed' : 'open'}::conversation_state_t,
              ${over.closed ? new Date() : null}, now() - interval '1 hour')
      RETURNING id`;
    await owner`
      INSERT INTO conversation_participants (conversation_id, user_id, unread_count, hidden_at,
                                             archived_at, muted_until)
      VALUES (${row!.id}::uuid, ${me}::uuid, ${unread}, ${over.hidden ? new Date() : null},
              ${over.archived ? new Date() : null},
              ${over.muted ? new Date(Date.now() + 86_400_000) : null}),
             (${row!.id}::uuid, ${other}::uuid, 0, NULL, NULL, NULL)`;
  };
  const inbox = (me: string, read: boolean) => owner`
    INSERT INTO inbox_items (user_id, template_code, deep_link, read_at)
    VALUES (${me}::uuid, ${template}, 'D16', ${read ? new Date() : null})`;
  const row = (me: string, channel: string, status: string, scheduledFor: string) => owner`
    INSERT INTO notifications (user_id, template_code, channel, locale, status, scheduled_for)
    VALUES (${me}::uuid, ${template}, ${channel}::notif_channel_t, 'en',
            ${status}::delivery_status_t, ${scheduledFor}::timestamptz)`;

  const memberCounts = (me: string) =>
    withMemberTx(member, me, async (tx) => {
      const [counts] = (await tx.execute(
        sql`SELECT ${unreadChatsSql(me)} AS chats, ${unreadActivitySql(me)} AS activity`,
      )) as unknown as { chats: number; activity: number }[];
      return { chats: Number(counts!.chats), activity: Number(counts!.activity) };
    });

  test('chats count the visible conversations with unread messages, muted included', async () => {
    const me = await newMember();
    await chat(me, 3);
    await chat(me, 1, { muted: true });
    await chat(me, 0);
    await chat(me, 2, { hidden: true });
    await chat(me, 2, { archived: true });
    await chat(me, 2, { closed: true });
    await inbox(me, false);
    await inbox(me, false);
    await inbox(me, true);
    expect(await memberCounts(me)).toEqual({ chats: 2, activity: 2 });
    expect(await withWorkerTx(worker, (tx) => pushBadgeCount(tx, me))).toBe(4);
  });

  test('the badge adds the due in-app rows not yet in the inbox, nothing else', async () => {
    const me = await newMember();
    await inbox(me, false);
    await row(me, 'in_app', 'queued', '1999-01-01T00:00:00Z'); // due: counts
    await row(me, 'in_app', 'queued', '2999-01-01T00:00:00Z'); // not due yet
    await row(me, 'in_app', 'sent', '1999-01-01T00:00:00Z'); // already in the inbox
    await row(me, 'push', 'queued', '1999-01-01T00:00:00Z'); // not an inbox row
    expect(await memberCounts(me)).toEqual({ chats: 0, activity: 1 });
    expect(await withWorkerTx(worker, (tx) => pushBadgeCount(tx, me))).toBe(2);
  });

  test('another member’s unread rows never count; nothing unread is 0', async () => {
    const [me, other] = [await newMember(), await newMember()];
    await chat(other, 5);
    await inbox(other, false);
    await row(other, 'in_app', 'queued', '1999-01-01T00:00:00Z');
    expect(await memberCounts(me)).toEqual({ chats: 0, activity: 0 });
    expect(await withWorkerTx(worker, (tx) => pushBadgeCount(tx, me))).toBe(0);
  });
});
