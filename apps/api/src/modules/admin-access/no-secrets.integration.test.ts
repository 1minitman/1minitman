import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminLoginAttempts,
  adminMfaFactors,
  adminRecoveryCodes,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { buildOpenApiDocument, createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { testAppDeps } from '../../platform/observability/test-support';
import { hashPassword } from '../../platform/passwords';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { createCatalogueRepository } from '../catalogues';
import { createTemplateRepository } from '../notifications';
import { createConfigAdminRepository, createPlatformAdminRepository } from '../platform-config';
import { createDirectorySnapshotStore, createTranslationsModule } from '../translations';
import { newRecoveryCodes } from './domain/recovery-codes';
import { base32Encode, generateTotpSecret, totpCode, totpStep } from './domain/totp';
import {
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
  newInviteToken,
  TOTP_SECRET_COLUMN,
} from './index';

// MOD-01 exit gate, item 8 (plan §10; MOD-01-QA-followup-no-secrets-in-responses, P-0219): no
// `/admin/v1` response carries a password hash, a TOTP secret, a recovery code or its digest, a
// session token or its hash, or an invite token or its hash. Two admins hold every kind of secret;
// one signs in for real and calls every operation of the admin document, reads with real ids and
// writes in a refused or harmless form, and the sign-in, step-up and invite steps are called both
// right and wrong. Every status, header and body is searched for every secret in every encoding
// the API could print it in. The only place a secret may travel is the session's own Set-Cookie
// on the steps that issue it, and there it must be HttpOnly.

const url = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const PASSWORD = 'a long synthetic passphrase for the scan';
const ORIGIN = 'http://localhost:5173';
const breach = { isBreached: () => Promise.resolve(false) };

/** One HTTP answer as the scanner sees it. */
export interface Answer {
  route: string;
  status: number;
  headers: Headers;
  body: string;
  /** The steps that issue a session: their own Set-Cookie may carry the token. */
  issuesCookie?: boolean;
}

/** Every text form a stored byte value could be printed in. */
const byteForms = (bytes: Uint8Array): string[] => {
  const buffer = Buffer.from(bytes);
  const hex = buffer.toString('hex');
  return [
    hex,
    hex.toUpperCase(),
    `\\x${hex}`,
    buffer.toString('base64'),
    buffer.toString('base64url'),
    Array.from(bytes).join(','),
  ];
};

/**
 * What the scanner finds in one answer: `route: label` per secret seen, and a Set-Cookie that is
 * not HttpOnly on a step that issues one. Exported for the test that proves it finds a secret.
 */
export const leaksIn = (answer: Answer, needles: ReadonlyMap<string, string[]>): string[] => {
  const found: string[] = [];
  const headerText: string[] = [];
  answer.headers.forEach((value, name) => {
    if (name.toLowerCase() === 'set-cookie') return;
    headerText.push(`${name}: ${value}`);
  });
  for (const cookie of answer.headers.getSetCookie()) {
    const value = cookie.split(';')[0]?.split('=').slice(1).join('=') ?? '';
    if (answer.issuesCookie) {
      if (value && !/;\s*HttpOnly/i.test(cookie)) {
        found.push(`${answer.route}: a Set-Cookie without HttpOnly`);
      }
    } else {
      headerText.push(`set-cookie: ${cookie}`);
    }
  }
  const text = `${headerText.join('\n')}\n${answer.body}`;
  for (const [label, forms] of needles) {
    if (forms.some((form) => form.length >= 8 && text.includes(form))) {
      found.push(`${answer.route}: ${label}`);
    }
  }
  return found;
};

describe('the secret scanner (P-0219)', () => {
  test('API gate: the scanner finds a secret in a body, a header and a plain Set-Cookie, and an HttpOnly issuing cookie passes', () => {
    const secret = new Uint8Array(randomBytes(20));
    const needles = new Map([['admin_mfa_factors.totp_secret_enc', byteForms(secret)]]);
    const base64 = Buffer.from(secret).toString('base64');
    const quiet = { route: 'GET /x', status: 200, headers: new Headers(), body: '{"ok":true}' };
    expect(leaksIn(quiet, needles)).toEqual([]);
    expect(leaksIn({ ...quiet, body: `{"factor":"${base64}"}` }, needles)).toEqual([
      'GET /x: admin_mfa_factors.totp_secret_enc',
    ]);
    const header = new Headers({ 'x-debug': Buffer.from(secret).toString('hex') });
    expect(leaksIn({ ...quiet, headers: header }, needles)).toHaveLength(1);
    const cookie = new Headers();
    cookie.append('set-cookie', `mm_admin=${base64}; Path=/; HttpOnly`);
    expect(leaksIn({ ...quiet, headers: cookie }, needles)).toHaveLength(1);
    expect(leaksIn({ ...quiet, headers: cookie, issuesCookie: true }, needles)).toEqual([]);
    const open = new Headers();
    open.append('set-cookie', `mm_admin=${base64}; Path=/`);
    expect(leaksIn({ ...quiet, headers: open, issuesCookie: true }, needles)).toEqual([
      'GET /x: a Set-Cookie without HttpOnly',
    ]);
  });
});

describe.skipIf(!url)('no secret in any /admin/v1 response (MOD-01 exit gate item 8)', () => {
  let database: Database;
  let memberDatabase: Database | null = null;
  let app: ReturnType<typeof createApp>;
  let operations: { method: string; template: string }[] = [];
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const admins: string[] = [];
  let roleId = '';
  const answers: Answer[] = [];
  /** Secret label → every text form of it. Filled as each secret comes into being. */
  const needles = new Map<string, string[]>();
  const add = (label: string, forms: string[]) =>
    needles.set(label, [...(needles.get(label) ?? []), ...forms]);

  interface Seeded {
    label: string;
    adminId: string;
    email: string;
    factorId: string;
    secret: Uint8Array;
  }
  let a: Seeded;
  let b: Seeded;
  let session = '';
  let ip = 0;
  const from = () => `198.51.100.${++ip}`;

  const record = async (route: string, res: Response, issuesCookie = false) => {
    answers.push({
      route,
      status: res.status,
      headers: res.headers,
      body: await res.text(),
      issuesCookie,
    });
    return res;
  };

  const send = (method: string, path: string, cookie: string, body?: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        'cf-connecting-ip': from(),
        ...(cookie ? { cookie } : {}),
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** The value of the admin session cookie a response sets, or ''. */
  const sessionTokenOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .find((c) => c.startsWith('mm_admin='))
      ?.slice('mm_admin='.length) ?? '';

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');

  const code = (secret: Uint8Array, offset = 0) => totpCode(secret, totpStep(new Date()) + offset);
  const wrongCode = (secret: Uint8Array) =>
    String((Number(code(secret)) + 500_000) % 1_000_000).padStart(6, '0');

  /** An active admin with a password, a confirmed TOTP factor and ten recovery codes. */
  const seed = async (label: string): Promise<Seeded> => {
    const email = `${label}.${run}@1minit.com`;
    const secret = generateTotpSecret();
    const factorId = crypto.randomUUID();
    const passwordHash = await hashPassword(PASSWORD);
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Scanned Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user!.id;
      await tx.insert(adminUserRoles).values({ adminId: id, roleId });
      await tx.insert(adminMfaFactors).values({
        id: factorId,
        adminId: id,
        kind: 'totp',
        label: 'Phone',
        totpSecretEnc: await cipher.encrypt(TOTP_SECRET_COLUMN, factorId, secret),
        confirmedAt: new Date(),
      });
      return id;
    });
    admins.push(adminId);
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    add(`${label}: admin_users.password_hash`, [passwordHash]);
    add(`${label}: the TOTP secret`, [base32Encode(secret), ...byteForms(secret)]);
    codes.forEach((plain, i) => add(`${label}: recovery code ${i + 1}`, [plain]));
    return { label, adminId, email, factorId, secret };
  };

  /** Signs in for real: password, a wrong code, the right code. The session cookie. */
  const signIn = async (who: Seeded) => {
    const first = await record(
      'POST /auth/password',
      await send('POST', '/auth/password', '', { email: who.email, password: PASSWORD }),
      true,
    );
    expect(first.status).toBe(200);
    const pending = cookiesOf(first);
    await record(
      'POST /auth/mfa/totp (wrong code)',
      await send('POST', '/auth/mfa/totp', pending, {
        factor_id: who.factorId,
        code: wrongCode(who.secret),
      }),
    );
    const second = await record(
      'POST /auth/mfa/totp',
      await send('POST', '/auth/mfa/totp', pending, {
        factor_id: who.factorId,
        code: code(who.secret),
      }),
      true,
    );
    expect(second.status).toBe(204);
    const cookie = cookiesOf(second);
    add(`${who.label}: the session token`, [sessionTokenOf(second)]);
    return cookie;
  };

  /** Every stored secret of the scanned admins, read back from the columns that hold them. */
  const storedSecrets = async (ids: string[]) => {
    const users = await database.db
      .select({ id: adminUsers.id, invite: adminUsers.inviteTokenHash })
      .from(adminUsers)
      .where(inArray(adminUsers.id, ids));
    for (const u of users) {
      if (u.invite) add(`${u.id}: admin_users.invite_token_hash`, byteForms(u.invite));
    }
    const factors = await database.db
      .select({ id: adminMfaFactors.id, enc: adminMfaFactors.totpSecretEnc })
      .from(adminMfaFactors)
      .where(inArray(adminMfaFactors.adminId, ids));
    for (const f of factors) {
      if (f.enc) add(`${f.id}: admin_mfa_factors.totp_secret_enc`, byteForms(f.enc));
    }
    const recovery = await database.db
      .select({ hash: adminRecoveryCodes.codeHash, adminId: adminRecoveryCodes.adminId })
      .from(adminRecoveryCodes)
      .where(inArray(adminRecoveryCodes.adminId, ids));
    recovery.forEach((r, i) =>
      add(`${r.adminId}: admin_recovery_codes.code_hash ${i + 1}`, byteForms(r.hash)),
    );
    const sessions = await database.db
      .select({ id: adminSessions.id, hash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(inArray(adminSessions.adminId, ids));
    for (const s of sessions) add(`${s.id}: admin_sessions.token_hash`, byteForms(s.hash));
    const attempts = await database.db
      .select({ hash: adminLoginAttempts.emailHash })
      .from(adminLoginAttempts)
      .where(inArray(adminLoginAttempts.adminId, ids))
      .limit(5);
    for (const t of attempts) add('admin_login_attempts.email_hash', byteForms(t.hash));
  };

  /** A path with real ids where the scan has them, and an unknown uuid elsewhere. */
  const fill = (template: string, real: boolean, ids: Record<string, string>) =>
    template.replace(/\{([^}]+)\}/g, (_, name: string) =>
      real && ids[name] ? encodeURIComponent(ids[name]) : crypto.randomUUID(),
    );

  /** Query parameters a list needs to answer at all. */
  const queryFor = (path: string, adminId: string) => {
    const now = new Date();
    const day = new Date(now.getTime() - 86_400_000);
    return path === '/audit'
      ? `?from=${day.toISOString()}&to=${now.toISOString()}&admin_id=${adminId}`
      : '';
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    if (memberUrl) {
      memberDatabase = createDatabase({
        url: memberUrl,
        surface: 'member',
        appEnv: 'local',
        max: 2,
      });
    }
    const access = createAdminAccess({
      appEnv: 'local',
      database,
      signIn: {
        state: createMemorySignInState(),
        cipher,
        passkeys: createPasskeyVerifier(ORIGIN),
        breach,
        passwordFloorMs: 0,
      },
    });
    // Every permission, through a test role: no `super_admin` grant (its holders are counted).
    roleId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `scan_${letters}`,
          name: `Scan ${letters}`,
          description: 'Every permission, for the no-secrets scan',
        })
        .returning({ id: adminRoles.id });
      await tx.execute(
        sql`INSERT INTO admin_role_permissions (role_id, permission_key)
            SELECT ${role!.id}::uuid, key FROM admin_permissions`,
      );
      return role!.id;
    });
    a = await seed('scan-a');
    b = await seed('scan-b');
    const base = testAppDeps();
    // The sign-in steps refuse without `admin.login`; generous here, the scan is not a limit test.
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'admin.login',
          scope: 'account_ip',
          maxRequests: 1_000,
          windowSeconds: 900,
          lockoutSeconds: 1800,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const surfaces = {
      ...base.surfaces,
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      idempotency: createMemoryIdempotencyStore(),
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: {
        readMe: access.readMe,
        signIn: access.signIn!,
        approvals: access.approvals,
        rbac: access.rbac,
        auditLog: access.auditLog,
        exports: access.exports,
        adminDirectory: access.adminDirectory,
        adminDevices: access.adminDevices,
        breakGlass: access.breakGlass,
      },
      notificationTemplates: { repository: createTemplateRepository(database) },
      configAdmin: {
        repository: createConfigAdminRepository(database),
        dropFlagCache: () => Promise.resolve(),
      },
      platformAdmin: { repository: createPlatformAdminRepository(database) },
      catalogues: { repository: createCatalogueRepository(database) },
      ...(memberDatabase
        ? {
            translations: createTranslationsModule({
              adminDatabase: database,
              memberDatabase,
              snapshots: createDirectorySnapshotStore(`/tmp/no-secrets-${run}`),
            }),
          }
        : {}),
    };
    app = createApp({ ...base, surfaces });
    const doc = buildOpenApiDocument({ ...base, surfaces }, 'admin') as {
      paths?: Record<string, Record<string, unknown>>;
    };
    operations = Object.entries(doc.paths ?? {})
      .filter(([path]) => path.startsWith('/admin/v1'))
      .flatMap(([path, item]) =>
        Object.keys(item)
          .filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
          .map((m) => ({ method: m.toUpperCase(), template: path.slice('/admin/v1'.length) })),
      );
  }, 60_000);

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const made = await tx
        .select({ id: adminUsers.id })
        .from(adminUsers)
        .where(sql`${adminUsers.email} LIKE ${`%.${run}@1minit.com`}`);
      const ids = [...new Set([...admins, ...made.map((row) => row.id)])];
      if (ids.length > 0) {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, ids));
        await tx
          .update(adminSessions)
          .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
          .where(and(inArray(adminSessions.adminId, ids), isNull(adminSessions.revokedAt)));
      }
      if (roleId) {
        await tx.delete(adminUserRoles).where(eq(adminUserRoles.roleId, roleId));
        await tx.delete(adminRolePermissions).where(eq(adminRolePermissions.roleId, roleId));
        await tx.delete(adminRoles).where(eq(adminRoles.id, roleId));
      }
    });
    await memberDatabase?.close();
    await database.close();
  });

  test('API gate: no /admin/v1 response carries a password hash, TOTP secret, recovery code, session token or invite token (item 8)', async () => {
    // B signs in too, so lists that show other admins show one with live secrets.
    await signIn(b);
    session = await signIn(a);

    // An invited admin: the accept step, right and wrong, and its token in the needles.
    const { token, tokenHash } = newInviteToken();
    const [invited] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUsers)
        .values({
          email: `scan-invited.${run}@1minit.com`,
          fullName: 'Synthetic Invited Admin',
          displayName: `scan invited ${letters}`.slice(0, 40),
          status: 'invited',
          inviteTokenHash: tokenHash,
          inviteExpiresAt: new Date(Date.now() + 72 * 3_600_000),
        })
        .returning({ id: adminUsers.id }),
    );
    admins.push(invited!.id);
    add('the invite token', [token]);
    add('admin_users.invite_token_hash (invited)', byteForms(tokenHash));
    const accepted = await record(
      'POST /invites/{token}/accept',
      await send('POST', `/invites/${token}/accept`, '', {}),
      true,
    );
    expect(accepted.status).toBe(204);
    add("the invited admin's session token", [sessionTokenOf(accepted)]);
    await record(
      'POST /invites/{token}/accept (used token)',
      await send('POST', `/invites/${token}/accept`, '', {}),
    );

    // Step-up: a wrong code, then a write after the step-up has expired, then a right code.
    await record(
      'POST /auth/step-up (wrong code)',
      await send('POST', '/auth/step-up', session, {
        factor_id: a.factorId,
        code: wrongCode(a.secret),
      }),
    );
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(Date.now() - 86_400_000) })
        .where(and(eq(adminSessions.adminId, a.adminId), isNull(adminSessions.revokedAt))),
    );
    const stale = await record(
      'POST /admin-sessions/revoke-all (step-up expired)',
      await send('POST', '/admin-sessions/revoke-all', session, {
        admin_id: b.adminId,
        reason: 'a synthetic reason for the scan',
      }),
    );
    expect(stale.status).toBe(403);
    await record(
      'POST /auth/step-up',
      await send('POST', '/auth/step-up', session, {
        factor_id: a.factorId,
        code: code(a.secret, 1),
      }),
      true,
    );

    await storedSecrets([a.adminId, b.adminId, invited!.id]);

    const [grant] = await database.db
      .select({ id: adminUserRoles.id })
      .from(adminUserRoles)
      .where(eq(adminUserRoles.adminId, b.adminId));
    const [audit] = await database.db
      .select({ id: adminAuditLog.id, createdAt: adminAuditLog.createdAt })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.adminId, a.adminId))
      .orderBy(desc(adminAuditLog.id))
      .limit(1);
    const [bSession] = await database.db
      .select({ id: adminSessions.id })
      .from(adminSessions)
      .where(and(eq(adminSessions.adminId, b.adminId), isNull(adminSessions.revokedAt)));
    const ids: Record<string, string> = {
      admin_id: b.adminId,
      role_id: roleId,
      grant_id: grant?.id ?? '',
      factor_id: b.factorId,
      session_id: bSession?.id ?? '',
      created_at: audit?.createdAt.toISOString() ?? '',
      id: String(audit?.id ?? ''),
    };

    // Every operation: reads with real ids (and with unknown ones, for the 404 bodies), writes
    // with an empty body and unknown ids, so each answers without changing a real row. The
    // sign-out runs last; the stream is an open response with no body to wait for.
    const skipped = ['GET /stream'];
    /** The steps that may set the session cookie (issue, renew or clear it). */
    const ISSUING = [
      'POST /auth/password',
      'POST /auth/mfa/totp',
      'POST /auth/recovery-code',
      'POST /auth/mfa/webauthn/verify',
      'POST /invites/{token}/accept',
      'POST /auth/step-up',
      'POST /auth/keep-alive',
      'POST /auth/sign-out',
    ];
    const last = 'POST /auth/sign-out';
    const order = [...operations].sort(
      (x, y) =>
        Number(`${x.method} ${x.template}` === last) - Number(`${y.method} ${y.template}` === last),
    );
    for (const op of order) {
      const name = `${op.method} ${op.template}`;
      if (skipped.includes(name)) continue;
      if (op.method === 'GET') {
        const path = fill(op.template, true, ids);
        await record(
          name,
          await send('GET', `${path}${queryFor(op.template, b.adminId)}`, session),
        );
        if (op.template.includes('{')) {
          await record(
            `${name} (unknown)`,
            await send('GET', fill(op.template, false, ids), session),
          );
        }
      } else {
        await record(
          name,
          await send(op.method, fill(op.template, false, ids), session, {}),
          ISSUING.includes(name),
        );
      }
    }

    const scanned = new Set(answers.map((answer) => answer.route.replace(/ \(.*\)$/, '')));
    const notScanned = operations
      .map((op) => `${op.method} ${op.template}`)
      .filter((name) => !scanned.has(name) && !skipped.includes(name));
    expect(notScanned).toEqual([]);
    expect(operations.length).toBeGreaterThan(100);
    expect(needles.size).toBeGreaterThan(20);
    expect(answers.flatMap((answer) => leaksIn(answer, needles))).toEqual([]);
  }, 180_000);
});
