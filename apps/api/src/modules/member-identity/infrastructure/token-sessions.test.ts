import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, outsideTransaction, withMemberTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { generateKeyPairSync } from 'node:crypto';
import { sessionDenyKey } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { accessTokenIssuer, accessTokenKeysFromEnv, createAccessTokens } from './token-access';
import {
  createSessionTokens,
  DENY_SECONDS,
  REAUTH_SECONDS,
  reauthKey,
  REFRESH_TOKEN_DAYS,
  type SessionTokens,
  type TokenPair,
} from './token-sessions';

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
// Only the owner changes a config value (migration 0095): the test does it in a rolled-back
// transaction and then runs as the member API.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const DAY = 86_400_000;

describe.skipIf(!memberUrl || !adminUrl || !redisUrl || !ownerUrl)(
  'the member token service on PostgreSQL and Redis (MOD-03-API-02)',
  () => {
    let database: Database;
    let admin: Database;
    let owner: Database;
    let redis: RedisClient;
    let service: SessionTokens;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keys = accessTokenKeysFromEnv({
      JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    })!;
    const access = createAccessTokens(keys, accessTokenIssuer('local'));

    let n = 0;
    const newMember = async () => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`member.${run}.${n}@example.test`}, 'Synthetic', 'onboarding', 4)
        RETURNING id::text AS id`);
      return row!.id;
    };

    const start = async (memberId?: string, clientKind: 'web' | 'app' = 'app') => {
      const id = memberId ?? (await newMember());
      const pair = await withMemberTx(database, id, (tx) =>
        service.startSession(tx, {
          clientKind,
          memberId: id,
          authMethod: 'password',
          ip: '192.0.2.1',
        }),
      );
      return { memberId: id, pair };
    };

    const sessionRow = async (id: string) => {
      const [row] = await admin.db.execute<{
        revoked: boolean;
        reason: string | null;
        absolute: string;
        created: string;
      }>(sql`
        SELECT revoked_at IS NOT NULL AS revoked, revoke_reason AS reason,
               absolute_expires_at::text AS absolute, created_at::text AS created
        FROM sessions WHERE id = ${id}::uuid`);
      return row!;
    };

    const isPair = (value: unknown): value is TokenPair =>
      typeof value === 'object' && value !== null && 'accessToken' in value;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
      owner = createDatabase({ url: ownerUrl!, surface: 'member', appEnv: 'local', max: 1 });
      redis = new RedisClient(redisUrl!);
      service = createSessionTokens({ database, redis, access });
    });

    afterAll(async () => {
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`member.${run}.%`}`),
        adminUrl,
      );
      redis.close();
      await database.close();
      await admin.close();
      await owner.close();
    });

    test('a session opens with a 90-day end, a 30-day refresh token and a verifying access token', async () => {
      const { memberId, pair } = await start();
      const row = await sessionRow(pair.sessionId);
      const lifetime = new Date(row.absolute).getTime() - new Date(row.created).getTime();
      expect(lifetime).toBe(90 * DAY);
      const refreshLife = pair.refreshTokenExpiresAt.getTime() - Date.now();
      expect(Math.abs(refreshLife - REFRESH_TOKEN_DAYS * DAY)).toBeLessThan(60_000);
      expect(pair.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await access.verify(pair.accessToken)).toMatchObject({
        memberId,
        sessionId: pair.sessionId,
      });
      // Only the digest is stored.
      const [stored] = await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM refresh_tokens
        WHERE session_id = ${pair.sessionId}::uuid AND token_hash = sha256(${pair.refreshToken}::bytea)`);
      expect(stored!.n).toBe(1);
    });

    test('P-0517: the session keeps the kind it was started with, in its row and every token', async () => {
      for (const kind of ['web', 'app'] as const) {
        const { pair } = await start(undefined, kind);
        const kindOf = async () =>
          (
            await admin.db.execute<{ kind: string }>(
              sql`SELECT client_kind AS kind FROM sessions WHERE id = ${pair.sessionId}::uuid`,
            )
          )[0]!.kind;
        expect(await kindOf()).toBe(kind);
        expect(await access.verify(pair.accessToken)).toMatchObject({ clientKind: kind });
        // A refresh reads the session's own kind; no request header reaches it.
        const next = await service.refresh(pair.refreshToken);
        if (!('accessToken' in next)) throw new Error('refresh refused');
        expect(await access.verify(next.accessToken)).toMatchObject({ clientKind: kind });
        expect(await kindOf()).toBe(kind);
      }
    });

    test('a refresh rotates: the old token is used and points at the new one', async () => {
      const { pair } = await start();
      const next = await service.refresh(pair.refreshToken);
      if (!isPair(next)) throw new Error(`refused: ${JSON.stringify(next)}`);
      expect(next.sessionId).toBe(pair.sessionId);
      expect(next.refreshToken).not.toBe(pair.refreshToken);
      const rows = await admin.db.execute<{ used: boolean; replaced: boolean }>(sql`
        SELECT used_at IS NOT NULL AS used, replaced_by IS NOT NULL AS replaced
        FROM refresh_tokens WHERE session_id = ${pair.sessionId}::uuid ORDER BY issued_at, id`);
      expect([...rows]).toEqual([
        { used: true, replaced: true },
        { used: false, replaced: false },
      ]);
      const third = await service.refresh(next.refreshToken);
      expect(isPair(third)).toBe(true);
    });

    test("reuse also removes that device's push tokens; another device keeps its own", async () => {
      const memberId = await newMember();
      const deviceOf = async (label: string) => {
        const [row] = await admin.db.execute<{ id: string }>(sql`
          INSERT INTO devices (user_id, fingerprint_hash, platform)
          VALUES (${memberId}::uuid, sha256(${`${run}.${label}`}::bytea), 'android')
          RETURNING id::text AS id`);
        return row!.id;
      };
      const [stolen, safe] = [await deviceOf('reuse-a'), await deviceOf('reuse-b')];
      const startOn = (deviceId: string) =>
        withMemberTx(database, memberId, (tx) =>
          service.startSession(tx, {
            clientKind: 'app',
            memberId,
            authMethod: 'password',
            ip: '192.0.2.1',
            deviceId,
          }),
        );
      const pair = await startOn(stolen);
      await startOn(safe);
      for (const [deviceId, label] of [
        [stolen, 'a'],
        [safe, 'b'],
      ] as const) {
        await admin.db.execute(sql`
          INSERT INTO push_tokens (user_id, device_id, token, platform)
          VALUES (${memberId}::uuid, ${deviceId}::uuid,
                  ${`ExponentPushToken[ts${run.replaceAll('-', '')}${label}]`}, 'android')`);
      }
      const count = async (deviceId: string) => {
        const [row] = await admin.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM push_tokens WHERE device_id = ${deviceId}::uuid`);
        return row!.n;
      };
      await service.refresh(pair.refreshToken);
      expect(await service.refresh(pair.refreshToken)).toEqual({
        refused: 'token_reuse',
        sessionId: pair.sessionId,
      });
      expect([await count(stolen), await count(safe)]).toEqual([0, 1]);
    });

    test('reuse of a used token ends the family: session revoked, newest token dead, denied', async () => {
      const { pair } = await start();
      const next = (await service.refresh(pair.refreshToken)) as TokenPair;
      expect(await service.refresh(pair.refreshToken)).toEqual({
        refused: 'token_reuse',
        sessionId: pair.sessionId,
      });
      expect(await sessionRow(pair.sessionId)).toMatchObject({
        revoked: true,
        reason: 'token_reuse',
      });
      expect(await service.refresh(next.refreshToken)).toEqual({ refused: 'session_expired' });
      const ttl = await redis.ttl(sessionDenyKey(pair.sessionId));
      expect(ttl).toBeGreaterThan(DENY_SECONDS - 5);
      expect(ttl).toBeLessThanOrEqual(DENY_SECONDS);
      const [live] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM refresh_tokens
        WHERE session_id = ${pair.sessionId}::uuid AND used_at IS NULL`);
      expect(live!.n).toBe(0);
    });

    test('five refreshes of one token at once: one pair, the family ended (strict, TRX-139)', async () => {
      const { pair } = await start();
      // Another transaction holds the token row while all five start, so they really contend.
      let pending: Promise<unknown>[] = [];
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT id FROM refresh_tokens WHERE token_hash = sha256(${pair.refreshToken}::bytea)
          FOR UPDATE`);
        // Five second actors on purpose (P-1411): each must contend for the row held here.
        pending = outsideTransaction(() =>
          Array.from({ length: 5 }, () => service.refresh(pair.refreshToken)),
        );
        await Bun.sleep(150);
      });
      const results = await Promise.all(pending);
      expect(results.filter(isPair)).toHaveLength(1);
      // The first reuse ends the session; a use that arrives after that finds it ended.
      const refusals = results
        .filter((r) => !isPair(r))
        .map((r) => (r as { refused: string }).refused);
      expect(refusals).toHaveLength(4);
      expect(refusals).toContain('token_reuse');
      expect(refusals.every((r) => r === 'token_reuse' || r === 'session_expired')).toBe(true);
      expect((await sessionRow(pair.sessionId)).reason).toBe('token_reuse');
    });

    test("API gate: parallel reuse revokes one family only; the member's other session lives", async () => {
      const { memberId, pair } = await start();
      const other = (await start(memberId)).pair;
      const fresh = await service.refresh(pair.refreshToken);
      expect(isPair(fresh)).toBe(true);
      // Six replays of the used token at once: the family ends once, with one reason.
      const results = await Promise.all(
        Array.from({ length: 6 }, () => service.refresh(pair.refreshToken)),
      );
      expect(results.filter(isPair)).toHaveLength(0);
      expect((await sessionRow(pair.sessionId)).reason).toBe('token_reuse');
      expect((await sessionRow(other.sessionId)).revoked).toBe(false);
      expect(isPair(await service.refresh(other.refreshToken))).toBe(true);
      const [live] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM refresh_tokens
        WHERE session_id = ${pair.sessionId}::uuid AND used_at IS NULL`);
      expect(live!.n).toBe(0);
    });

    test('a reuse while Redis fails still answers token_reuse, revokes and logs', async () => {
      const { pair } = await start();
      await service.refresh(pair.refreshToken);
      const logged: string[] = [];
      const failing = {
        set: () => Promise.reject(new Error('redis down')),
        exists: (key: string) => redis.exists(key),
      } as unknown as RedisClient;
      const logger = {
        error: (message: string) => logged.push(message),
        warn: () => {},
      } as unknown as Logger;
      const degraded = createSessionTokens({ database, redis: failing, access, logger });
      expect(await degraded.refresh(pair.refreshToken)).toEqual({
        refused: 'token_reuse',
        sessionId: pair.sessionId,
      });
      expect((await sessionRow(pair.sessionId)).reason).toBe('token_reuse');
      expect(logged).toEqual(['session deny list not written after token reuse']);
      // Called directly, a deny that Redis never answers rejects after the timeout.
      const silent = { set: () => new Promise(() => {}) } as unknown as RedisClient;
      const stuck = createSessionTokens({ database, redis: silent, access, reauthTimeoutMs: 20 });
      await expect(stuck.deny([pair.sessionId])).rejects.toThrow(/timed out/);
    });

    test('an unknown or malformed token is unauthenticated', async () => {
      expect(await service.refresh('x'.repeat(43))).toEqual({ refused: 'unauthenticated' });
      expect(await service.refresh('short')).toEqual({ refused: 'unauthenticated' });
      expect(await service.refresh('*'.repeat(43))).toEqual({ refused: 'unauthenticated' });
    });

    test('past the absolute end, past the token expiry or revoked: session_expired', async () => {
      const ended = await start();
      // The token rows are kept valid so only the session's end decides.
      await admin.db.execute(sql`
        UPDATE sessions SET created_at = now() - interval '91 days',
               absolute_expires_at = now() - interval '1 day'
        WHERE id = ${ended.pair.sessionId}::uuid`);
      expect(await service.refresh(ended.pair.refreshToken)).toEqual({
        refused: 'session_expired',
      });

      const old = await start();
      await admin.db.execute(sql`
        UPDATE refresh_tokens SET issued_at = now() - interval '31 days',
               expires_at = now() - interval '1 day'
        WHERE session_id = ${old.pair.sessionId}::uuid`);
      expect(await service.refresh(old.pair.refreshToken)).toEqual({ refused: 'session_expired' });

      const out = await start();
      const ids = await withMemberTx(database, out.memberId, (tx) =>
        service.revoke(tx, { memberId: out.memberId, reason: 'sign_out' }),
      );
      expect(ids).toEqual([out.pair.sessionId]);
      expect(await service.refresh(out.pair.refreshToken)).toEqual({ refused: 'session_expired' });
    });

    test('a refresh token never outlives its session', async () => {
      const { pair } = await start();
      await admin.db.execute(sql`
        UPDATE sessions SET absolute_expires_at = now() + interval '2 days'
        WHERE id = ${pair.sessionId}::uuid`);
      const next = (await service.refresh(pair.refreshToken)) as TokenPair;
      const left = next.refreshTokenExpiresAt.getTime() - Date.now();
      expect(left).toBeLessThan(2 * DAY + 60_000);
      expect(left).toBeGreaterThan(2 * DAY - 60_000);
    });

    test('revoke ends the chosen sessions, keeps the excepted one, and deny lists them', async () => {
      const first = await start();
      const second = await start(first.memberId);
      const third = await start(first.memberId);
      const others = await withMemberTx(database, first.memberId, (tx) =>
        service.revoke(tx, {
          memberId: first.memberId,
          reason: 'sign_out_others',
          except: first.pair.sessionId,
        }),
      );
      expect(others.sort()).toEqual([second.pair.sessionId, third.pair.sessionId].sort());
      expect((await sessionRow(first.pair.sessionId)).revoked).toBe(false);
      expect((await sessionRow(second.pair.sessionId)).reason).toBe('sign_out_others');
      await service.deny(others);
      for (const id of others) expect(await redis.exists(sessionDenyKey(id))).toBe(true);
      expect(await redis.exists(sessionDenyKey(first.pair.sessionId))).toBe(false);

      const none = await withMemberTx(database, first.memberId, (tx) =>
        service.revoke(tx, { memberId: first.memberId, reason: 'sign_out', sessionIds: [] }),
      );
      expect(none).toEqual([]);
      const one = await withMemberTx(database, first.memberId, (tx) =>
        service.revoke(tx, {
          memberId: first.memberId,
          reason: 'sign_out',
          sessionIds: [first.pair.sessionId],
        }),
      );
      expect(one).toEqual([first.pair.sessionId]);
    });

    test('revoke spends every live refresh token of the ended sessions only', async () => {
      const first = await start();
      const second = await start(first.memberId);
      await withMemberTx(database, first.memberId, (tx) =>
        service.revoke(tx, {
          memberId: first.memberId,
          reason: 'sign_out',
          sessionIds: [second.pair.sessionId],
        }),
      );
      const unspent = async (sessionId: string) => {
        const [row] = await admin.db.execute<{ count: number }>(sql`
          SELECT count(*)::int AS count FROM refresh_tokens
           WHERE session_id = ${sessionId}::uuid AND used_at IS NULL`);
        return row!.count;
      };
      expect(await unspent(second.pair.sessionId)).toBe(0);
      expect(await unspent(first.pair.sessionId)).toBe(1);
    });

    test('with no absolute lifetime configured a session does not open (503)', async () => {
      const memberId = await newMember();
      class RolledBack extends Error {}
      let thrown: unknown;
      try {
        await withMemberTx(owner, memberId, async (tx) => {
          await tx.execute(
            sql`UPDATE remote_config SET value = '"none"' WHERE key = 'auth.session_absolute_days'`,
          );
          await tx.execute(sql`SET LOCAL ROLE app_api`);
          try {
            await service.startSession(tx, { clientKind: 'app', memberId, authMethod: 'password' });
          } catch (error) {
            thrown = error;
          }
          throw new RolledBack();
        });
      } catch (error) {
        if (!(error instanceof RolledBack)) throw error;
      }
      expect(thrown).toBeInstanceOf(ProblemError);
      expect((thrown as ProblemError).code).toBe('dependency_unavailable');
    });

    test('the re-auth window lasts 5 minutes for its session only, and fails closed', async () => {
      const { memberId, pair } = await start();
      const principal = { memberId, sessionId: pair.sessionId, clientKind: 'app' as const };
      expect(await service.recentAuth.isRecent(principal)).toBe(false);
      await service.openReauthWindow(pair.sessionId);
      expect(await service.recentAuth.isRecent(principal)).toBe(true);
      const ttl = await redis.ttl(reauthKey(pair.sessionId));
      expect(ttl).toBeGreaterThan(REAUTH_SECONDS - 5);
      expect(ttl).toBeLessThanOrEqual(REAUTH_SECONDS);
      expect(
        await service.recentAuth.isRecent({
          clientKind: 'app',
          memberId,
          sessionId: crypto.randomUUID(),
        }),
      ).toBe(false);

      const silent = {
        exists: () => new Promise<boolean>(() => {}),
        get: () => new Promise<string | null>(() => {}),
      } as unknown as RedisClient;
      const stuck = createSessionTokens({ database, redis: silent, access, reauthTimeoutMs: 20 });
      await expect(stuck.recentAuth.isRecent(principal)).rejects.toThrow(/timed out/);
      await expect(stuck.reauthMethod(pair.sessionId)).rejects.toThrow(/timed out/);
    });

    test('the window holds the re-auth method; a legacy window reads as unknown, none as null', async () => {
      const { pair } = await start();
      expect(await service.reauthMethod(pair.sessionId)).toBeNull();
      await service.openReauthWindow(pair.sessionId, 'email_code');
      expect(await redis.get(reauthKey(pair.sessionId))).toBe('email_code');
      expect(await service.reauthMethod(pair.sessionId)).toBe('email_code');
      await service.openReauthWindow(pair.sessionId, 'password');
      expect(await service.reauthMethod(pair.sessionId)).toBe('password');
      // A window opened before the method was stored (value `1`), or without a method.
      await service.openReauthWindow(pair.sessionId);
      expect(await redis.get(reauthKey(pair.sessionId))).toBe('1');
      expect(await service.reauthMethod(pair.sessionId)).toBe('unknown');
      await redis.del(reauthKey(pair.sessionId));
    });
  },
);
