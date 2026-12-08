import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { adminMfaFactors, adminSessions, adminUsers } from '@1minitman/db/schema';
import { eq, inArray } from 'drizzle-orm';
import type { AdminRequest } from '../../platform/auth/admin';
import {
  ADMIN_SESSION_ABSOLUTE_MS,
  generateSessionToken,
  hashSessionToken,
  isWellFormedToken,
  sessionState,
  sessionTimes,
} from './domain/session';
import {
  ADMIN_COOKIE_NAME,
  clearedSessionCookie,
  createAdminAccess,
  LOCAL_ADMIN_COOKIE_NAME,
  readSessionToken,
  sessionCookie,
} from './index';

const NOW = new Date('2026-12-07T10:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe('admin session tokens', () => {
  test('a token is 256 random bits, base64url, and only its SHA-256 is stored', () => {
    const token = generateSessionToken();
    expect(isWellFormedToken(token)).toBe(true);
    expect(generateSessionToken()).not.toBe(token);
    expect(hashSessionToken(token)).toHaveLength(32);
    expect(Buffer.from(hashSessionToken(token)).toString('hex')).not.toContain(token);
  });

  test('junk never passes as a token', () => {
    for (const junk of [
      '',
      'abc',
      `${generateSessionToken()}=`,
      'x'.repeat(43).replace('x', '%'),
    ]) {
      expect(isWellFormedToken(junk)).toBe(false);
    }
  });

  test('idle expiry never passes the 8 h absolute expiry (the CHECK of admin_sessions)', () => {
    expect(sessionTimes(NOW, 30)).toEqual({
      idleExpiresAt: minutes(30),
      expiresAt: new Date(NOW.getTime() + ADMIN_SESSION_ABSOLUTE_MS),
    });
    const lateTouch = new Date(NOW.getTime() + ADMIN_SESSION_ABSOLUTE_MS - 60_000);
    expect(sessionTimes(lateTouch, 30, NOW).idleExpiresAt).toEqual(sessionTimes(NOW, 30).expiresAt);
  });

  test('a bad idle value from config never reaches the insert', () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => sessionTimes(NOW, bad)).toThrow(RangeError);
    }
  });

  test('a session is live, revoked, idle or expired', () => {
    const row = { revokedAt: null, idleExpiresAt: minutes(30), expiresAt: minutes(480) };
    expect(sessionState(row, NOW)).toBe('live');
    expect(sessionState({ ...row, revokedAt: NOW }, NOW)).toBe('revoked');
    expect(sessionState(row, minutes(30))).toBe('idle');
    expect(sessionState(row, minutes(480))).toBe('expired');
  });
});

describe('admin session cookie (TRX-009)', () => {
  const token = generateSessionToken();

  test('outside local: __Host- prefix, HttpOnly, Secure, SameSite=Strict, host-only, Path=/', () => {
    const cookie = sessionCookie('staging', token, minutes(480), NOW);
    expect(cookie).toBe(
      `${ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=28800`,
    );
    expect(cookie).not.toContain('Domain');
  });

  test('on local: no prefix and no Secure, for plain http://localhost', () => {
    expect(sessionCookie('local', token, minutes(1), NOW)).toBe(
      `${LOCAL_ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=60`,
    );
  });

  test('clearing sets an empty value and Max-Age=0', () => {
    expect(clearedSessionCookie('production')).toBe(
      `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`,
    );
  });

  test('only the admin cookie is read from the Cookie header', () => {
    const header = `theme=dark; ${ADMIN_COOKIE_NAME}=${token}; other=1`;
    expect(readSessionToken('staging', header)).toBe(token);
    expect(readSessionToken('local', header)).toBeUndefined();
    expect(readSessionToken('staging', null)).toBeUndefined();
    expect(readSessionToken('staging', `${ADMIN_COOKIE_NAME}=`)).toBeUndefined();
    expect(readSessionToken('staging', 'garbage')).toBeUndefined();
  });
});

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('the session port on PostgreSQL (MOD-01 rule 1, first step)', () => {
  let database: Database;
  let adminId: string;
  let factorId: string;
  const created: string[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    const suffix = crypto.randomUUID().slice(0, 8);
    await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `session.${suffix}@1minit.com`,
          fullName: 'Synthetic Session Admin',
          displayName: 'Synthetic',
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: NOW,
        })
        .returning({ id: adminUsers.id });
      adminId = user?.id ?? '';
      const [factor] = await tx
        .insert(adminMfaFactors)
        .values({
          adminId,
          kind: 'totp',
          label: 'test',
          totpSecretEnc: new Uint8Array([1]),
          confirmedAt: NOW,
        })
        .returning({ id: adminMfaFactors.id });
      factorId = factor?.id ?? '';
    });
  });

  afterAll(async () => {
    if (!adminId) return database.close();
    await withAdminTx(database, async (tx) => {
      if (created.length) await tx.delete(adminSessions).where(inArray(adminSessions.id, created));
      await tx.delete(adminMfaFactors).where(eq(adminMfaFactors.adminId, adminId));
      await tx.delete(adminUsers).where(eq(adminUsers.id, adminId));
    });
    await database.close();
  });

  const request = (cookie?: string): AdminRequest => ({
    method: 'GET',
    path: '/admin/v1/me',
    headers: new Headers(cookie ? { cookie } : {}),
    ip: '203.0.113.7',
  });

  test('a cookie of a live session yields the principal; the token itself is not stored', async () => {
    const access = createAdminAccess({ appEnv: 'staging', database });
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factorId,
      ip: '203.0.113.7',
      userAgent: 'test',
      idleMinutes: 30,
    });
    created.push(issued.sessionId);
    const result = await access.session(
      request(sessionCookie('staging', issued.token, issued.expiresAt)),
    );
    expect(result).toEqual({ allow: true, principal: { adminId, sessionId: issued.sessionId } });

    const [row] = await database.db
      .select({ hash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(eq(adminSessions.id, issued.sessionId));
    expect(Buffer.from(row?.hash ?? []).equals(Buffer.from(hashSessionToken(issued.token)))).toBe(
      true,
    );
  });

  test('no cookie, a malformed cookie or an unknown token is unauthenticated', async () => {
    const access = createAdminAccess({ appEnv: 'staging', database });
    expect(await access.session(request())).toEqual({ allow: false, code: 'unauthenticated' });
    expect(await access.session(request(`${ADMIN_COOKIE_NAME}=nope`))).toEqual({
      allow: false,
      code: 'unauthenticated',
    });
    expect(await access.session(request(`${ADMIN_COOKIE_NAME}=${generateSessionToken()}`))).toEqual(
      {
        allow: false,
        code: 'unauthenticated',
      },
    );
  });

  test('a revoked, idle or expired session is session_expired', async () => {
    const issue = async () => {
      const issued = await createAdminAccess({ appEnv: 'staging', database }).sessions.issue({
        adminId,
        mfaFactorId: factorId,
        idleMinutes: 30,
      });
      created.push(issued.sessionId);
      return issued;
    };
    const cookieOf = (token: string) => `${ADMIN_COOKIE_NAME}=${token}`;

    const revoked = await issue();
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test' })
        .where(eq(adminSessions.id, revoked.sessionId)),
    );
    const now = createAdminAccess({ appEnv: 'staging', database });
    expect(await now.session(request(cookieOf(revoked.token)))).toEqual({
      allow: false,
      code: 'session_expired',
      details: { cause: 'revoked' },
    });

    const idle = await issue();
    const later = createAdminAccess({
      appEnv: 'staging',
      database,
      now: () => new Date(idle.idleExpiresAt.getTime() + 1),
    });
    expect(await later.session(request(cookieOf(idle.token)))).toEqual({
      allow: false,
      code: 'session_expired',
      details: { cause: 'idle' },
    });

    const muchLater = createAdminAccess({
      appEnv: 'staging',
      database,
      now: () => new Date(idle.expiresAt.getTime() + 1),
    });
    expect(await muchLater.session(request(cookieOf(idle.token)))).toEqual({
      allow: false,
      code: 'session_expired',
      details: { cause: 'expired' },
    });
  });
});
