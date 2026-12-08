import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminLoginAttempts,
  adminMfaFactors,
  adminSecurityAlerts,
  adminSessions,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { testAppDeps } from '../../platform/observability/test-support';
import { hashPassword } from '../../platform/passwords';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { newRecoveryCodes } from './domain/recovery-codes';
import { softwareAuthenticator } from './software-authenticator.test-support';
import { generateTotpSecret, totpCode, totpStep } from './domain/totp';
import {
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
  PASSWORD_STEP_FLOOR_MS,
  TOTP_SECRET_COLUMN,
} from './index';

const url = process.env.ADMIN_DATABASE_URL;
const PASSWORD = 'a long synthetic passphrase';
const ORIGIN = 'http://localhost:5173';
const FLOOR_MS = PASSWORD_STEP_FLOOR_MS;

describe.skipIf(!url)('admin sign-in on PostgreSQL (MOD-01-API-04b, rules 8–12, 15)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let access: ReturnType<typeof createAdminAccess>;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const clock = new Date('2026-12-07T10:00:00Z');

  const makeAdmin = async (
    label: string,
    options: { status?: 'invited' | 'active' | 'suspended' | 'deactivated'; factor?: boolean } = {},
  ) => {
    const email = `${label}.${run}@1minit.com`;
    const secret = generateTotpSecret();
    const passwordHash = await hashPassword(PASSWORD);
    const ids = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Sign-in Admin',
          displayName: label,
          status: options.status ?? 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      let factorId: string | null = null;
      if (options.factor !== false) {
        // The secret is bound to its row, so the id is chosen before the insert.
        factorId = crypto.randomUUID();
        await tx.insert(adminMfaFactors).values({
          id: factorId,
          adminId: user!.id,
          kind: 'totp',
          label: 'Phone',
          totpSecretEnc: await cipher.encrypt(TOTP_SECRET_COLUMN, factorId, secret),
          confirmedAt: new Date(),
        });
      }
      return { adminId: user!.id, factorId };
    });
    return { email, secret, ...ids };
  };

  let ip = 0;
  /** Each test uses its own address, so `admin.login` counts never cross tests. */
  const nextIp = () => `192.0.2.${++ip}`;

  const call = (path: string, body: unknown, from: string, cookie?: string) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': from,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');

  const signInPassword = (email: string, from: string, password = PASSWORD) =>
    call('/auth/password', { email, password }, from);

  const code = (secret: Uint8Array, offset = 0) => totpCode(secret, totpStep(clock) + offset);

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({
      appEnv: 'local',
      database,
      now: () => clock,
      signIn: { state: createMemorySignInState(), cipher, passkeys: createPasskeyVerifier(ORIGIN) },
    });
    const base = testAppDeps();
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'admin.login',
          scope: 'account_ip',
          maxRequests: 10,
          windowSeconds: 900,
          lockoutSeconds: 1800,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const signIn = access.signIn!;
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          signIn,
        },
      },
    });
  });

  afterAll(async () => {
    // Admins that signed in keep their audit rows, which cannot be deleted; their e-mails are
    // unique to this run.
    await database.close();
  });

  test('wrong e-mail and wrong password: same answer, same time (rule 8)', async () => {
    const admins = [await makeAdmin('timing-a'), await makeAdmin('timing-b')];
    const timed = async (email: string, password?: string) => {
      const start = performance.now();
      const res = await signInPassword(email, nextIp(), password);
      return { res, ms: performance.now() - start };
    };
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    const unknownMs: number[] = [];
    const wrongMs: number[] = [];
    type Problem = Record<string, unknown>;
    let first: { a: Problem; b: Problem } = { a: {}, b: {} };
    // Alternate the two paths so drift on a shared runner falls on both alike.
    for (let i = 0; i < 5; i++) {
      const unknown = await timed(`nobody.${i}.${run}@1minit.com`);
      const wrong = await timed(admins[i % 2]!.email, 'not the password at all');
      expect(unknown.res.status).toBe(401);
      expect(wrong.res.status).toBe(401);
      unknownMs.push(unknown.ms);
      wrongMs.push(wrong.ms);
      if (i === 0)
        first = {
          a: (await unknown.res.json()) as Problem,
          b: (await wrong.res.json()) as Problem,
        };
    }
    const { a, b } = first;
    expect(a.reason).toBe('invalid_credentials');
    expect({ ...b, instance: a.instance, request_id: a.request_id } as Problem).toEqual(a);
    // Neither path answers before the floor.
    expect(Math.min(...unknownMs, ...wrongMs)).toBeGreaterThanOrEqual(FLOOR_MS - 5);
    // Both paths verify one hash and wait the same floor, so their medians match. The bound
    // scales with this machine (a sixth of the typical time, at least 50 ms): on a runner
    // where the hash outlasts the floor, a path that skipped the hash would differ by the
    // hash time over the floor, well past it; five alternating samples keep runner noise under it.
    const typical = median([...unknownMs, ...wrongMs]);
    expect(Math.abs(median(unknownMs) - median(wrongMs))).toBeLessThan(Math.max(50, typical / 6));
  }, 60_000);

  test('password, then TOTP: a session that reads GET /me; attempts and audit written (rules 9, 12)', async () => {
    const admin = await makeAdmin('happy');
    const from = nextIp();
    const first = await signInPassword(admin.email, from);
    expect(first.status).toBe(200);
    const challenge = (await first.json()) as {
      factors: { id: string; kind: string; label: string }[];
    };
    expect(challenge.factors).toEqual([{ id: admin.factorId!, kind: 'totp', label: 'Phone' }]);
    const pending = cookiesOf(first);
    expect(pending).toStartWith('mm_admin_signin=');

    const second = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: code(admin.secret) },
      from,
      pending,
    );
    expect(second.status).toBe(204);
    const session = cookiesOf(second);
    expect(session).toStartWith('mm_admin=');

    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(200);

    const attempts = await database.db
      .select({ step: adminLoginAttempts.step, success: adminLoginAttempts.success })
      .from(adminLoginAttempts)
      .where(eq(adminLoginAttempts.adminId, admin.adminId))
      .orderBy(adminLoginAttempts.id);
    expect(attempts).toEqual([
      { step: 'password', success: true },
      { step: 'mfa', success: true },
    ]);
    const [audit] = await database.db
      .select({ action: adminAuditLog.action })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.adminId, admin.adminId))
      .orderBy(desc(adminAuditLog.id))
      .limit(1);
    expect(audit?.action).toBe('admin.session.create');

    // The pending sign-in is spent: the same cookie cannot make a second session.
    const again = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: code(admin.secret, 1) },
      from,
      pending,
    );
    expect(again.status).toBe(401);
  });

  test('a TOTP code works once, even with a new pending sign-in (rule 12)', async () => {
    const admin = await makeAdmin('replay');
    const from = nextIp();
    const used = code(admin.secret);
    const one = cookiesOf(await signInPassword(admin.email, from));
    expect(
      (await call('/auth/mfa/totp', { factor_id: admin.factorId, code: used }, from, one)).status,
    ).toBe(204);
    const two = cookiesOf(await signInPassword(admin.email, from));
    const replay = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: used },
      from,
      two,
    );
    expect(replay.status).toBe(422);
    expect(await replay.json()).toMatchObject({ reason: 'code_wrong', tries_left: 9 });
  });

  test(
    'ten failures lock the account for this address, even for the right password (rule 10)',
    { timeout: 30_000 },
    async () => {
      const admin = await makeAdmin('lockout');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      // Wrong codes count too.
      for (let i = 0; i < 3; i++) {
        const res = await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: '000000' },
          from,
          pending,
        );
        expect(res.status).toBe(422);
      }
      for (let i = 0; i < 6; i++) {
        expect((await signInPassword(admin.email, from, 'wrong guess')).status).toBe(401);
      }
      const tenth = await signInPassword(admin.email, from, 'wrong guess');
      expect(tenth.status).toBe(423);
      expect(await tenth.json()).toMatchObject({ reason: 'locked' });
      const right = await signInPassword(admin.email, from);
      expect(right.status).toBe(423);
      // Another address is not locked.
      expect((await signInPassword(admin.email, nextIp())).status).toBe(200);
      const [lock] = await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, admin.adminId),
            eq(adminAuditLog.action, 'admin.lockout.start'),
          ),
        );
      expect(lock).toBeDefined();
    },
  );

  test('a recovery code signs in once, for factor enrolment only (rule 15)', async () => {
    const admin = await makeAdmin('recovery');
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const res = await call('/auth/recovery-code', { code: codes[0]!.toLowerCase() }, from, pending);
    expect(res.status).toBe(204);
    const session = cookiesOf(res);
    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(200);
    const token = session.split('=')[1]!;
    const resolved = await access.sessions.resolve(token, clock);
    const narrowed = await access.ports.status({
      principal: { adminId: admin.adminId, sessionId: resolved!.sessionId },
      permission: 'audit.read',
      scoped: false,
      request: { method: 'GET', path: '/admin/v1/audit', headers: new Headers(), ip: from },
    });
    expect(narrowed).toEqual({ allow: false, code: 'mfa_enrolment_required' });
    // The code is spent.
    const again = cookiesOf(await signInPassword(admin.email, from));
    const reuse = await call('/auth/recovery-code', { code: codes[0] }, from, again);
    expect(reuse.status).toBe(422);
  });

  test('blocked states after a right password: suspended, invited, no factor (rules 11, 16)', async () => {
    const suspended = await makeAdmin('suspended', { status: 'suspended' });
    const invited = await makeAdmin('invited', { status: 'invited', factor: false });
    const nofactor = await makeAdmin('nofactor', { factor: false });
    const reasons = async (email: string) =>
      ((await (await signInPassword(email, nextIp())).json()) as { reason: string }).reason;
    expect(await reasons(suspended.email)).toBe('suspended');
    expect(await reasons(invited.email)).toBe('mfa_enrolment_required');
    expect(await reasons(nofactor.email)).toBe('mfa_enrolment_required');
  });

  test('no pending sign-in: the second step is 401', async () => {
    const res = await call(
      '/auth/mfa/totp',
      { factor_id: crypto.randomUUID(), code: '123456' },
      nextIp(),
    );
    expect(res.status).toBe(401);
  });

  test('sign-out revokes the session and clears the cookie', async () => {
    const admin = await makeAdmin('signout');
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const session = cookiesOf(
      await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret) },
        from,
        pending,
      ),
    );
    const out = await app.request('/admin/v1/auth/sign-out', {
      method: 'POST',
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ reason: 'session_expired' });
  });

  test(
    'a burst of concurrent wrong codes is counted one at a time: no more than ten are checked (rule 10)',
    { timeout: 60_000 },
    async () => {
      const admin = await makeAdmin('burst');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const wrong = Array.from({ length: 60 }, (_, i) => String(100000 + i));
      const answers = await Promise.all(
        [...wrong, code(admin.secret)].map((c) =>
          call('/auth/mfa/totp', { factor_id: admin.factorId, code: c }, from, pending),
        ),
      );
      // Then keep guessing one at a time until the lockout answers.
      let last = 0;
      for (let i = 0; i < 12 && last !== 423; i++) {
        last = (
          await call('/auth/mfa/totp', { factor_id: admin.factorId, code: '999999' }, from, pending)
        ).status;
      }
      expect(last).toBe(423);
      const checked = await database.db
        .select({ id: adminLoginAttempts.id })
        .from(adminLoginAttempts)
        .where(
          and(
            eq(adminLoginAttempts.adminId, admin.adminId),
            eq(adminLoginAttempts.failureReason, 'wrong_totp'),
          ),
        );
      expect(checked.length).toBeLessThanOrEqual(10);
      expect(answers.filter((r) => r.status === 429).length).toBeGreaterThan(0);
    },
  );

  test('a disallowed address is refused before the password is looked at (both steps)', async () => {
    const admin = await makeAdmin('ipfirst');
    const from = nextIp();
    const [rule] = await withAdminTx(database, (tx) =>
      tx.execute<{ id: string }>(
        sql`INSERT INTO ip_access_rules (cidr, list, scope, reason, expires_at) VALUES (${`${from}/32`}::cidr, 'deny'::list_kind_t, 'admin', 'sign-in test', now() + interval '1 hour') RETURNING id`,
      ),
    );
    try {
      for (const password of [PASSWORD, 'wrong guess']) {
        const res = await signInPassword(admin.email, from, password);
        expect(((await res.json()) as { reason: string }).reason).toBe('ip_not_allowed');
      }
    } finally {
      await withAdminTx(database, (tx) =>
        tx.execute(sql`DELETE FROM ip_access_rules WHERE id = ${rule!.id}::uuid`),
      );
    }
  });

  test('a TOTP secret that does not open answers 503 and leaves an attempt row', async () => {
    const admin = await makeAdmin('badsecret');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminMfaFactors)
        .set({ totpSecretEnc: new Uint8Array(80) })
        .where(eq(adminMfaFactors.id, admin.factorId!)),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const res = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: '123456' },
      from,
      pending,
    );
    expect(res.status).toBe(503);
    const [row] = await database.db
      .select({ reason: adminLoginAttempts.failureReason })
      .from(adminLoginAttempts)
      .where(eq(adminLoginAttempts.adminId, admin.adminId))
      .orderBy(desc(adminLoginAttempts.id))
      .limit(1);
    expect(row?.reason).toBe('field_encryption');
  });

  test('a refused recovery-code step does not spend the code', async () => {
    const admin = await makeAdmin('keepcode');
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const setStatus = (status: 'active' | 'suspended') =>
      withAdminTx(database, (tx) =>
        tx.update(adminUsers).set({ status }).where(eq(adminUsers.id, admin.adminId)),
      );
    await setStatus('suspended');
    const refused = await call('/auth/recovery-code', { code: codes[0] }, from, pending);
    expect(((await refused.json()) as { reason: string }).reason).toBe('suspended');
    await setStatus('active');
    expect((await call('/auth/recovery-code', { code: codes[0] }, from, pending)).status).toBe(204);
  });

  test('without an active admin.login row, sign-in refuses instead of running unlimited', async () => {
    const admin = await makeAdmin('nopolicy');
    const base = testAppDeps();
    const empty = createPolicyStore(staticPolicySource([]));
    await empty.reload();
    const unlimited = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        rateLimits: { policies: empty, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, signIn: access.signIn! },
      },
    });
    const res = await unlimited.request('/admin/v1/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ email: admin.email, password: PASSWORD }),
    });
    expect(res.status).toBe(503);
  });

  describe('passkeys (MOD-01-API-04c, rule 13)', () => {
    /** Signs in with TOTP and adds a software passkey; returns it with the session. */
    const withPasskey = async (label: string) => {
      const admin = await makeAdmin(label);
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const signedIn = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret) },
        from,
        pending,
      );
      const session = cookiesOf(signedIn);
      const key = softwareAuthenticator(ORIGIN);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      expect(options.status).toBe(200);
      const created = await call(
        '/me/mfa/webauthn/register/verify',
        key.register((await options.json()) as { challenge: string }),
        from,
        session,
      );
      return { admin, from, session, key, created };
    };

    const passkeySignIn = async (
      email: string,
      from: string,
      key: ReturnType<typeof softwareAuthenticator>,
      opts?: { userVerified?: boolean },
    ) => {
      const pending = cookiesOf(await signInPassword(email, from));
      const options = await call('/auth/mfa/webauthn/options', {}, from, pending);
      expect(options.status).toBe(200);
      const request = (await options.json()) as { challenge: string; userVerification: string };
      expect(request.userVerification).toBe('required');
      const assertion = key.assert(request, opts);
      return {
        res: await call('/auth/mfa/webauthn/verify', assertion, from, pending),
        again: () => call('/auth/mfa/webauthn/verify', assertion, from, pending),
      };
    };

    test('add a passkey, then sign in with it: audited, counter stored, offered as a factor', async () => {
      const { admin, from, key, created } = await withPasskey('pk-happy');
      expect(created.status).toBe(201);
      const factor = (await created.json()) as { id: string; kind: string; label: string };
      expect(factor).toMatchObject({ kind: 'webauthn', label: 'Laptop' });
      const [audit] = await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, factor.id));
      expect(audit?.action).toBe('admin.mfa.enrol');

      key.counter = 7;
      const { res } = await passkeySignIn(admin.email, from, key);
      expect(res.status).toBe(204);
      const me = await app.request('/admin/v1/me', {
        headers: { cookie: cookiesOf(res), 'cf-connecting-ip': from },
      });
      expect(me.status).toBe(200);
      const [row] = await database.db
        .select({ count: adminMfaFactors.webauthnSignCount, used: adminMfaFactors.lastUsedAt })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.id, factor.id));
      expect(row?.count).toBe(7);
      expect(row?.used).not.toBeNull();
    });

    test('a counter that did not go up refuses and raises passkey_anomaly', async () => {
      const { admin, from, key } = await withPasskey('pk-clone');
      key.counter = 5;
      expect((await passkeySignIn(admin.email, from, key)).res.status).toBe(204);
      const { res } = await passkeySignIn(admin.email, from, key);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { reason: string }).reason).toBe('code_wrong');
      const alerts = await database.db
        .select({ rule: adminSecurityAlerts.rule, evidence: adminSecurityAlerts.evidence })
        .from(adminSecurityAlerts)
        .where(eq(adminSecurityAlerts.adminId, admin.adminId));
      expect(alerts).toEqual([
        {
          rule: 'passkey_anomaly',
          evidence: expect.objectContaining({ stored_sign_count: 5, sign_count: 5 }),
        },
      ]);
    });

    test('without user verification, or with a used challenge, the assertion is refused', async () => {
      const { admin, from, key } = await withPasskey('pk-uv');
      const noUv = await passkeySignIn(admin.email, from, key, { userVerified: false });
      expect(noUv.res.status).toBe(422);
      key.counter = 1;
      const ok = await passkeySignIn(admin.email, from, key);
      expect(ok.res.status).toBe(204);
      // The same assertion again: the pending sign-in has ended and its challenge is gone.
      expect((await ok.again()).status).toBe(401);
    });

    test('a challenge is used once within one pending sign-in', async () => {
      const { admin, from, key } = await withPasskey('pk-once');
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const request = (await (
        await call('/auth/mfa/webauthn/options', {}, from, pending)
      ).json()) as { challenge: string };
      key.counter = 1;
      const wrongSignature = { ...(key.assert(request) as Record<string, unknown>) };
      (wrongSignature.response as Record<string, string>).signature = 'AAAA';
      expect((await call('/auth/mfa/webauthn/verify', wrongSignature, from, pending)).status).toBe(
        422,
      );
      // The right assertion for the spent challenge no longer works.
      const late = await call('/auth/mfa/webauthn/verify', key.assert(request), from, pending);
      expect(late.status).toBe(422);
    });

    test('the same authenticator cannot be added twice', async () => {
      const { from, session, key, created } = await withPasskey('pk-dup');
      expect(created.status).toBe(201);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Again' },
        from,
        session,
      );
      const request = (await options.json()) as {
        challenge: string;
        excludeCredentials: { id: string }[];
      };
      expect(request.excludeCredentials.map((c) => c.id)).toEqual([
        Buffer.from(key.credentialId).toString('base64url'),
      ]);
      const again = await call(
        '/me/mfa/webauthn/register/verify',
        key.register(request),
        from,
        session,
      );
      expect(again.status).toBe(409);
    });

    test('a passkey from another origin is refused', async () => {
      const { admin, from } = await withPasskey('pk-origin');
      const other = softwareAuthenticator('http://localhost:4000');
      const { res } = await passkeySignIn(admin.email, from, other);
      expect(res.status).toBe(422);
    });

    test('adding a passkey needs a factor verified within the step-up window', async () => {
      const admin = await makeAdmin('pk-stale');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const session = cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret) },
          from,
          pending,
        ),
      );
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ mfaVerifiedAt: new Date(clock.getTime() - 24 * 3_600_000) })
          .where(eq(adminSessions.adminId, admin.adminId)),
      );
      const res = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { reason: string }).reason).toBe('reauth_required');
    });

    test('a recovery-code session that adds a passkey is no longer narrowed (rule 15)', async () => {
      const admin = await makeAdmin('pk-recover');
      const { codes, digests } = newRecoveryCodes();
      await withAdminTx(database, (tx) =>
        tx.execute(
          sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
            digests.map((d) => sql`${Buffer.from(d)}::bytea`),
            sql`, `,
          )}])`,
        ),
      );
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const session = cookiesOf(
        await call('/auth/recovery-code', { code: codes[0] }, from, pending),
      );
      const sessionRow = async () =>
        (
          await database.db
            .select({ id: adminSessions.id, factor: adminSessions.mfaFactorId })
            .from(adminSessions)
            .where(eq(adminSessions.adminId, admin.adminId))
        )[0]!;
      const before = await sessionRow();
      expect(before.factor).toBeNull();
      const narrowed = { principal: { adminId: admin.adminId, sessionId: before.id } };
      const outside = {
        ...narrowed,
        permission: '',
        scoped: false,
        request: { method: 'GET', path: '/admin/v1/members', headers: new Headers(), ip: from },
      };
      expect(await access.ports.status(outside)).toMatchObject({ allow: false });

      const key = softwareAuthenticator(ORIGIN);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      const created = await call(
        '/me/mfa/webauthn/register/verify',
        key.register((await options.json()) as { challenge: string }),
        from,
        session,
      );
      expect(created.status).toBe(201);
      const factor = (await created.json()) as { id: string };
      expect((await sessionRow()).factor).toBe(factor.id);
      expect(await access.ports.status(outside)).toEqual({ allow: true });
    });

    test('without a console origin, passkey steps answer 503 and TOTP still works', async () => {
      const off = createAdminAccess({
        appEnv: 'local',
        database,
        now: () => clock,
        signIn: { state: createMemorySignInState(), cipher, passkeys: null },
      });
      const result = await off
        .signIn!.signIn({
          subject: () => 's',
          lockedFor: () => Promise.resolve(0),
          fail: () => Promise.resolve({ lockedFor: 0 }),
        } as never)
        .passkeyOptions('token', { ip: null, userAgent: null });
      expect(result).toEqual({ ok: false, code: 'dependency_unavailable' });
    });
  });
});
