import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createMemberPushTokens } from './infrastructure/member-push-tokens';

// MOD-11-API-02 on the local PostgreSQL: the API's push-token store runs as app_api and answers
// the contract's shape. The lifecycle itself is proved in `@1minitman/db`'s push-tokens.test.ts.
// Every row here is synthetic and goes with its fixture users.
const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Push-token tests need DATABASE_URL and DATABASE_MIGRATION_URL in CI');
}

const owner = ready ? postgres(urls.owner!, { max: 2, onnotice: () => {} }) : null;
const database = ready
  ? createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const store = database ? createMemberPushTokens(database) : null;
const users: string[] = [];

afterAll(async () => {
  if (!owner) return;
  if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  await owner.end();
  await database?.close();
});

const signedIn = async () => {
  const [userId, deviceId, sessionId] = [randomUUID(), randomUUID(), randomUUID()];
  users.push(userId);
  await owner!`INSERT INTO users (id, email, first_name)
    VALUES (${userId}, ${`push-api-${userId}@example.test`}, 'Test')`;
  await owner!`INSERT INTO devices (id, user_id, fingerprint_hash, platform)
    VALUES (${deviceId}, ${userId}, sha256(${deviceId}::text::bytea), 'android')`;
  await owner!`INSERT INTO sessions (id, user_id, device_id, auth_method, absolute_expires_at, client_kind)
    VALUES (${sessionId}, ${userId}, ${deviceId}, 'phone_otp', now() + interval '1 day', 'app')`;
  return { userId, deviceId, sessionId };
};
const token = () => `ExpoPushToken[api${randomUUID().replaceAll('-', '')}]`;
const rowOf = async (value: string) => {
  const [row] = await owner!<{ user_id: string; device_id: string; provider: string }[]>`
    SELECT user_id, device_id, provider FROM push_tokens WHERE token = ${value}`;
  return row;
};

describe.skipIf(!ready)('member push tokens on PostgreSQL (app_api)', () => {
  test("register answers the contract's row; the device is the session's", async () => {
    const a = await signedIn();
    const value = token();
    const answer = await store!.register(a.userId, a.sessionId, {
      token: value,
      platform: 'android',
      os_permission: 'denied',
    });
    expect(answer).toEqual({
      id: expect.any(String),
      platform: 'android',
      os_permission: 'denied',
      is_active: true,
      created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
    expect(await rowOf(value)).toEqual({
      user_id: a.userId,
      device_id: a.deviceId,
      provider: 'expo',
    });
  });

  test("forget deletes the member's own token and leaves another's", async () => {
    const a = await signedIn();
    const b = await signedIn();
    const mine = token();
    const theirs = token();
    await store!.register(a.userId, a.sessionId, {
      token: mine,
      platform: 'ios',
      os_permission: 'granted',
    });
    await store!.register(b.userId, b.sessionId, {
      token: theirs,
      platform: 'ios',
      os_permission: 'granted',
    });
    await store!.forget(a.userId, theirs);
    await store!.forget(a.userId, mine);
    expect(await rowOf(mine)).toBeUndefined();
    expect((await rowOf(theirs))?.user_id).toBe(b.userId);
  });
});
