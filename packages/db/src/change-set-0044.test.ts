import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0044_push_delivery.sql (MOD-11-WRK-02a; TRX-191; GAP-MOD11-73) on a real
// database: the worker login writes push tickets; a ticket goes with its notification (so the
// 90-day retention of `notifications` covers it) and with its token; the checks refuse a
// malformed status; the discreet copy is published in en and marked provisional. Every row
// written here is synthetic and removed again.
const urls = { worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const users: string[] = [];

afterAll(async () => {
  if (ready && users.length > 0) await worker`DELETE FROM users WHERE id IN ${worker(users)}`;
  await worker.end();
});

const fixture = async () => {
  const [user] = await worker<{ id: string }[]>`
    INSERT INTO users (email) VALUES (${`sc0044-${randomUUID()}@example.test`}) RETURNING id`;
  users.push(user!.id);
  const [token] = await worker<{ id: string }[]>`
    INSERT INTO push_tokens (user_id, token, platform)
    VALUES (${user!.id}, ${`ExpoPushToken[sc0044${randomUUID().replaceAll('-', '')}]`}, 'ios')
    RETURNING id`;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO notifications (user_id, template_code, channel, locale)
    VALUES (${user!.id}, 'N03', 'push', 'en') RETURNING id`;
  return { tokenId: token!.id, notificationId: row!.id };
};
const ticket = (notificationId: string, tokenId: string, status = 'ok') => worker`
  INSERT INTO notification_push_tickets (notification_id, push_token_id, ticket_id, ticket_status)
  VALUES (${notificationId}, ${tokenId}, ${status === 'ok' ? 'tk_sc0044' : null}, ${status})`;
const count = async (notificationId: string) => {
  const [row] = await worker<{ n: number }[]>`
    SELECT count(*)::int AS n FROM notification_push_tickets WHERE notification_id = ${notificationId}`;
  return row!.n;
};
const refused = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (reason: unknown) => (reason as { code?: string }).code,
  );

describe.skipIf(!ready)('migration 0044: push tickets and the discreet copy', () => {
  test('a ticket goes with its notification', async () => {
    const f = await fixture();
    await ticket(f.notificationId, f.tokenId);
    expect(await count(f.notificationId)).toBe(1);
    await worker`DELETE FROM notifications WHERE id = ${f.notificationId}`;
    expect(await count(f.notificationId)).toBe(0);
  });

  test('a ticket goes with its token', async () => {
    const f = await fixture();
    await ticket(f.notificationId, f.tokenId, 'device_not_registered');
    await worker`DELETE FROM push_tokens WHERE id = ${f.tokenId}`;
    expect(await count(f.notificationId)).toBe(0);
  });

  test('one ticket per notification and token; a malformed status is refused', async () => {
    const f = await fixture();
    await ticket(f.notificationId, f.tokenId);
    expect(await refused(ticket(f.notificationId, f.tokenId))).toBe('23505');
    const other = await fixture();
    expect(await refused(ticket(other.notificationId, other.tokenId, 'Not OK'))).toBe('23514');
  });

  test('the discreet copy is published in en, plain text, provisional', async () => {
    const rows = await worker<
      { key: string; value: string; is_icu: boolean; description: string }[]
    >`
      SELECT key, value, is_icu, description FROM i18n_strings
       WHERE key IN ('notif.discreet.title', 'notif.discreet.body') AND locale = 'en'
         AND status = 'published' ORDER BY key`;
    expect(rows.map((r) => [r.key, r.value, r.is_icu])).toEqual([
      ['notif.discreet.body', 'You have a new notification', false],
      ['notif.discreet.title', '1minitman', false],
    ]);
    for (const row of rows) expect(row.description).toContain('GAP-MOD11-73');
  });
});
