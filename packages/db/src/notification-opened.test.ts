import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { markNotificationOpened } from './notification-opened';
import { databaseReady } from './test-env';
import { withMemberTx } from './transactions';

// Proves migration 0372_notification_opened.sql (P-1384, TRX-1159, GAP-STD18-04):
// mark_notification_opened() opens the calling member's own sent or delivered push, answers true
// again without a write when it is already opened, and answers false, changing nothing, for
// another member's push, a row of another channel, an id nobody holds, and a push not sent.
const urls = {
  api: process.env.DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);

describe.skipIf(!ready)('mark_notification_opened (migration 0372)', () => {
  let member: Database;
  let owner: postgres.Sql;
  let template: string;
  const made: string[] = [];

  beforeAll(async () => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(urls.migration!, { max: 1, onnotice: () => {} });
    const [row] = await owner<{ code: string }[]>`
      SELECT code FROM notification_templates ORDER BY code LIMIT 1`;
    template = row!.code;
  });
  afterAll(async () => {
    if (made.length > 0) await owner`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    await owner.end();
    await member.close();
  });

  const newMember = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, role, is_verified, verified_at, status)
      VALUES (${`p1384-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now(), 'active')
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };
  const newRow = async (userId: string, status: string, channel = 'push') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, status)
      VALUES (${userId}::uuid, ${template}, ${channel}::notif_channel_t, 'en',
              ${status}::delivery_status_t)
      RETURNING id::text AS id`;
    return row!.id;
  };
  const statusOf = async (id: string) =>
    (
      await owner<
        { status: string }[]
      >`SELECT status::text AS status FROM notifications WHERE id = ${id}::uuid`
    )[0]!.status;
  const open = (memberId: string, id: string) =>
    withMemberTx(member, memberId, (tx) => markNotificationOpened(tx, id));

  test('a sent or delivered push of my own is opened; a repeat answers true and stays opened', async () => {
    const me = await newMember();
    for (const status of ['sent', 'delivered']) {
      const id = await newRow(me, status);
      expect(await open(me, id)).toBe(true);
      expect(await statusOf(id)).toBe('opened');
      expect(await open(me, id)).toBe(true);
      expect(await statusOf(id)).toBe('opened');
    }
  });

  test('another member’s push, another channel, an unknown id and an unsent push all answer false, unchanged', async () => {
    const [me, other] = [await newMember(), await newMember()];
    const theirs = await newRow(other, 'sent');
    expect(await open(me, theirs)).toBe(false);
    expect(await statusOf(theirs)).toBe('sent');
    const email = await newRow(me, 'sent', 'email');
    expect(await open(me, email)).toBe(false);
    expect(await statusOf(email)).toBe('sent');
    expect(await open(me, randomUUID())).toBe(false);
    for (const status of ['queued', 'batched', 'throttled', 'failed', 'suppressed']) {
      const id = await newRow(me, status);
      expect(await open(me, id)).toBe(false);
      expect(await statusOf(id)).toBe(status);
    }
  });

  test('outside a member transaction it is refused (the 0007 actor guard)', async () => {
    const me = await newMember();
    const id = await newRow(me, 'sent');
    const api = postgres(urls.api!, { max: 1, onnotice: () => {} });
    try {
      await expect(api`SELECT mark_notification_opened(${id}::uuid)`).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await api.end();
    }
    expect(await statusOf(id)).toBe('sent');
  });
});
