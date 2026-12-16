import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  forgetDevicePushTokens,
  forgetEndedSessionsPushTokens,
  forgetPushToken,
  recordPushOutcomes,
  registerPushToken,
  sendablePushTokens,
} from './push-tokens';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx, type Tx } from './transactions';

// MOD-11-API-02 on PostgreSQL 16 [SQL]: the token lifecycle (GAP-MOD11-58), the send filter and
// rule 12. Every row is synthetic and goes with its fixture users (`ON DELETE CASCADE`).
const urls = { member: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady({ DATABASE_URL: urls.member, WORKER_DATABASE_URL: urls.worker });

describe.skipIf(!ready)('push tokens on PostgreSQL', () => {
  let worker: Database;
  let member: Database;
  const users: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    member = createDatabase({ url: urls.member ?? '', surface: 'member', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    // A user delete cascades into partitioned tables: under the lock partition DDL takes (40P01).
    if (users.length > 0) {
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`,
        urls.worker,
      );
    }
    await worker.close();
    await member.close();
  }, 120_000);

  /** A member with one device and a session on it; `device: false` gives a session with none. */
  const signedIn = async (device = true) => {
    const userId = crypto.randomUUID();
    users.push(userId);
    const deviceId = device ? crypto.randomUUID() : null;
    const sessionId = crypto.randomUUID();
    await withWorkerTx(worker, async (tx) => {
      await tx.execute(sql`INSERT INTO users (id, email, first_name)
        VALUES (${userId}, ${`push-${userId}@example.test`}, 'Test')`);
      if (deviceId) {
        await tx.execute(sql`INSERT INTO devices (id, user_id, fingerprint_hash, platform)
          VALUES (${deviceId}, ${userId}, sha256(${deviceId}::text::bytea), 'ios')`);
      }
      await tx.execute(sql`INSERT INTO sessions (id, user_id, device_id, auth_method, absolute_expires_at, client_kind)
        VALUES (${sessionId}, ${userId}, ${deviceId}, 'password', now() + interval '1 day', 'app')`);
    });
    return { userId, deviceId, sessionId };
  };
  const token = () => `ExponentPushToken[t${crypto.randomUUID().replaceAll('-', '')}]`;
  const asMember = <T>(memberId: string, fn: (tx: Tx) => Promise<T>) =>
    withMemberTx(member, memberId, fn);
  const rowOf = async (value: string) => {
    const [row] = await worker.sql<
      {
        user_id: string;
        device_id: string | null;
        os_permission: string;
        is_active: boolean;
        invalidated: boolean;
        succeeded: boolean;
      }[]
    >`SELECT user_id, device_id, os_permission, is_active,
        invalidated_at IS NOT NULL AS invalidated, last_success_at IS NOT NULL AS succeeded
      FROM push_tokens WHERE token = ${value}`;
    return row;
  };
  const register = (
    who: { userId: string; sessionId: string },
    value: string,
    osPermission: 'granted' | 'denied' | 'provisional' = 'granted',
  ) =>
    asMember(who.userId, (tx) =>
      registerPushToken(tx, {
        memberId: who.userId,
        sessionId: who.sessionId,
        token: value,
        platform: 'ios',
        osPermission,
      }),
    );

  test("a new token is the member's, on the session's device", async () => {
    const a = await signedIn();
    const value = token();
    const record = await register(a, value);
    expect(record).toMatchObject({
      deviceId: a.deviceId,
      platform: 'ios',
      osPermission: 'granted',
      isActive: true,
    });
    expect(record.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect((await rowOf(value))?.user_id).toBe(a.userId);
  });

  test('a session with no device records the token with none and stops nothing', async () => {
    const a = await signedIn(false);
    const first = token();
    const second = token();
    await register(a, first);
    expect((await register(a, second)).deviceId).toBeNull();
    expect((await rowOf(first))?.is_active).toBe(true);
  });

  test("another member's session does not lend its device", async () => {
    const a = await signedIn();
    const b = await signedIn();
    const value = token();
    const record = await asMember(a.userId, (tx) =>
      registerPushToken(tx, {
        memberId: a.userId,
        sessionId: b.sessionId,
        token: value,
        platform: 'android',
        osPermission: 'granted',
      }),
    );
    expect(record.deviceId).toBeNull();
  });

  test('a token held by another account moves to the signed-in member, active again', async () => {
    const a = await signedIn();
    const b = await signedIn();
    const value = token();
    await register(a, value);
    await withWorkerTx(worker, (tx) =>
      recordPushOutcomes(tx, [{ token: value, outcome: 'not_registered' }]),
    );
    expect((await rowOf(value))?.is_active).toBe(false);
    const moved = await register(b, value, 'provisional');
    expect(moved).toMatchObject({
      deviceId: b.deviceId,
      osPermission: 'provisional',
      isActive: true,
    });
    const row = await rowOf(value);
    expect([row?.user_id, row?.invalidated]).toEqual([b.userId, false]);
  });

  test("a new token on a device deletes the member's older ones there (OS rotation)", async () => {
    const a = await signedIn();
    const old = token();
    const fresh = token();
    await register(a, old);
    // Another member's token on the same device is not the member's to delete.
    const b = await signedIn();
    const theirs = token();
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${b.userId}, ${a.deviceId}, ${theirs}, 'ios')`),
    );
    await register(a, fresh);
    expect(await rowOf(old)).toBeUndefined();
    expect((await rowOf(fresh))?.is_active).toBe(true);
    expect(await rowOf(theirs)).toBeDefined();
    // The old token sent again is the device's token once more, and the newer one goes.
    await register(a, old);
    expect([(await rowOf(old))?.is_active, await rowOf(fresh)]).toEqual([true, undefined]);
  });

  test('only active tokens under granted or provisional are sendable', async () => {
    const a = await signedIn(false);
    const granted = token();
    const provisional = token();
    const denied = token();
    const gone = token();
    await register(a, granted);
    await register(a, provisional, 'provisional');
    await register(a, denied, 'denied');
    await register(a, gone);
    await withWorkerTx(worker, (tx) =>
      recordPushOutcomes(tx, [{ token: gone, outcome: 'not_registered' }]),
    );
    const sendable = await withWorkerTx(worker, (tx) => sendablePushTokens(tx, a.userId));
    expect(sendable.map((s) => s.token).sort()).toEqual([granted, provisional].sort());
    // A denied token is kept for NT1.
    expect((await rowOf(denied))?.is_active).toBe(true);
  });

  test('outcomes: delivered sets last_success_at, not registered stops it, other changes nothing', async () => {
    const a = await signedIn(false);
    const [ok, gone, other] = [token(), token(), token()];
    for (const value of [ok, gone, other]) await register(a, value);
    await withWorkerTx(worker, (tx) =>
      recordPushOutcomes(tx, [
        { token: ok, outcome: 'delivered' },
        { token: gone, outcome: 'not_registered' },
        { token: other, outcome: 'other' },
      ]),
    );
    const [okRow, goneRow, otherRow] = await Promise.all([rowOf(ok), rowOf(gone), rowOf(other)]);
    expect([okRow?.succeeded, okRow?.invalidated]).toEqual([true, false]);
    expect([goneRow?.is_active, goneRow?.invalidated, goneRow?.succeeded]).toEqual([
      false,
      true,
      false,
    ]);
    expect([otherRow?.is_active, otherRow?.succeeded, otherRow?.invalidated]).toEqual([
      true,
      false,
      false,
    ]);
    await withWorkerTx(worker, (tx) => recordPushOutcomes(tx, []));
  });

  test("forgetting deletes the member's own token only", async () => {
    const a = await signedIn();
    const b = await signedIn();
    const mine = token();
    const theirs = token();
    await register(a, mine);
    await register(b, theirs);
    await asMember(a.userId, (tx) => forgetPushToken(tx, a.userId, theirs));
    await asMember(a.userId, (tx) => forgetPushToken(tx, a.userId, token()));
    expect(await rowOf(theirs)).toBeDefined();
    await asMember(a.userId, (tx) => forgetPushToken(tx, a.userId, mine));
    expect(await rowOf(mine)).toBeUndefined();
  });

  test('forgetting a device deletes its tokens, for that member only', async () => {
    const a = await signedIn();
    const b = await signedIn();
    const first = token();
    await register(a, first);
    // A second row on the device (rotation now keeps one; older rows can predate that).
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${a.userId}, ${a.deviceId}, ${token()}, 'ios')`),
    );
    await register(b, token());
    expect(
      await asMember(b.userId, (tx) => forgetDevicePushTokens(tx, b.userId, a.deviceId!)),
    ).toBe(0);
    expect(
      await asMember(a.userId, (tx) => forgetDevicePushTokens(tx, a.userId, a.deviceId!)),
    ).toBe(2);
    expect(await rowOf(first)).toBeUndefined();
    const left = await withWorkerTx(worker, (tx) => sendablePushTokens(tx, b.userId));
    expect(left).toHaveLength(1);
  });

  test('ending sessions forgets their devices, unless the member is still signed in there', async () => {
    const a = await signedIn();
    const b = await signedIn();
    // A second live session of a on its own device, and b signed in on a's phone.
    const again = crypto.randomUUID();
    await withWorkerTx(worker, async (tx) => {
      await tx.execute(sql`INSERT INTO sessions (id, user_id, device_id, auth_method, absolute_expires_at, client_kind)
        VALUES (${again}, ${a.userId}, ${a.deviceId}, 'password', now() + interval '1 day', 'app')`);
    });
    const mine = token();
    await register(a, mine);
    const ended = (ids: string[]) =>
      asMember(a.userId, (tx) => forgetEndedSessionsPushTokens(tx, a.userId, ids));
    expect(await ended([])).toBe(0);
    // b's session id names nothing of a's, even where a holds a token on b's phone.
    const onTheirPhone = token();
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO push_tokens (user_id, device_id, token, platform)
        VALUES (${a.userId}, ${b.deviceId}, ${onTheirPhone}, 'ios')`),
    );
    expect(await ended([b.sessionId])).toBe(0);
    expect(await rowOf(onTheirPhone)).toBeDefined();
    // One of two live sessions on the device ends: the device keeps its token.
    expect(await ended([a.sessionId])).toBe(0);
    expect(await rowOf(mine)).toBeDefined();
    // Both end together: the token goes.
    expect(await ended([a.sessionId, again])).toBe(1);
    expect(await rowOf(mine)).toBeUndefined();
  });

  test('a revoked or expired session elsewhere on the device does not keep the tokens', async () => {
    const a = await signedIn();
    const [revoked, lapsed] = [crypto.randomUUID(), crypto.randomUUID()];
    await withWorkerTx(worker, async (tx) => {
      await tx.execute(sql`INSERT INTO sessions (id, user_id, device_id, auth_method, absolute_expires_at, revoked_at, client_kind)
        VALUES (${revoked}, ${a.userId}, ${a.deviceId}, 'password', now() + interval '1 day', now(), 'app'),
               (${lapsed}, ${a.userId}, ${a.deviceId}, 'password', now() - interval '1 minute', NULL, 'app')`);
    });
    const mine = token();
    await register(a, mine);
    expect(
      await asMember(a.userId, (tx) => forgetEndedSessionsPushTokens(tx, a.userId, [a.sessionId])),
    ).toBe(1);
  });
});
