import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createMemberNotificationOpens } from './infrastructure/member-notification-opens';

// P-1384 (GAP-STD18-04) on the local PostgreSQL: the API's store runs as app_api, in the member's
// own transaction, through migration 0372's definer (app_api holds no UPDATE on notifications).
// The function's every case is proved in `@1minitman/db`'s notification-opened.test.ts.
const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Notification-open tests need DATABASE_URL and DATABASE_MIGRATION_URL in CI');
}

const owner = ready ? postgres(urls.owner!, { max: 2, onnotice: () => {} }) : null;
const database = ready
  ? createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const store = database ? createMemberNotificationOpens(database) : null;
const users: string[] = [];

afterAll(async () => {
  if (!owner) return;
  if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  await owner.end();
  await database?.close();
});

const member = async () => {
  const id = randomUUID();
  users.push(id);
  await owner!`INSERT INTO users (id, email, first_name)
    VALUES (${id}, ${`opened-api-${id}@example.test`}, 'Test')`;
  return id;
};
const pushOf = async (userId: string) => {
  const [row] = await owner!<{ id: string }[]>`
    INSERT INTO notifications (user_id, template_code, channel, locale, status)
    SELECT ${userId}::uuid, code, 'push', 'en', 'delivered'
      FROM notification_templates ORDER BY code LIMIT 1
    RETURNING id::text AS id`;
  return row!.id;
};
const statusOf = async (id: string) =>
  (
    await owner!<
      { status: string }[]
    >`SELECT status::text AS status FROM notifications WHERE id = ${id}::uuid`
  )[0]!.status;

describe.skipIf(!ready)('member notification opens on PostgreSQL (app_api)', () => {
  test('my delivered push is opened, a repeat answers true; another member gets false', async () => {
    const [me, other] = [await member(), await member()];
    const id = await pushOf(me);
    expect(await store!.open(other, id)).toBe(false);
    expect(await statusOf(id)).toBe('delivered');
    expect(await store!.open(me, id)).toBe(true);
    expect(await statusOf(id)).toBe('opened');
    expect(await store!.open(me, id)).toBe(true);
    expect(await store!.open(me, randomUUID())).toBe(false);
  });
});
