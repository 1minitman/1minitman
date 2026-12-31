import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { IncidentLinkViewSchema } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminLoginAttempts,
  adminMfaFactors,
  adminNotifications,
  adminRolePermissions,
  adminRoles,
  adminSecurityAlerts,
  adminSessions,
  adminUserRoles,
  adminUsers,
  securityIncidents,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../app';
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
import { incidentLinkView } from '../network-incidents';
import { generateTotpSecret, totpCode, totpStep } from './domain/totp';
import { alertMailKey, createAlertMailer } from './infrastructure/alert-mail';
import { INVITE_RECIPIENT_COLUMN } from './infrastructure/admin-management-executors';
import { raiseAlert } from './infrastructure/alerts-repository';
import {
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
  onAuditCommitted,
  withAuditedAdminTx,
  TOTP_SECRET_COLUMN,
  type AuditAppended,
  type RaisedAlert,
} from './index';

const url = process.env.ADMIN_DATABASE_URL;
const PASSWORD = 'a long synthetic passphrase';

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword(PASSWORD));

describe.skipIf(!url)('admin sign-in alerts on PostgreSQL (MOD-01-API-09 (a), rules 22–23)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  /** Waits for the failed steps' alert rules, which run after the answer (P-0914). */
  let alertsSettled: () => Promise<void>;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  /** 10:00 UTC is 11:00 in Lagos, outside the seeded off-hours window (00:00–05:00). */
  let clock = new Date('2026-12-07T10:00:00Z');
  /** Every alert the module told the stream about, in order. */
  const raised: RaisedAlert[] = [];
  /** Admins whose tabs heard `session.revoked`. */
  const ended: string[] = [];
  const testRoleIds: string[] = [];
  /** What the module reported as a failed rule; none is expected. */
  const warnings: unknown[] = [];

  /** A network of its own for each test: other tests' failures never count towards spray. */
  const nets: number[] = [];
  const nextNet = () => {
    const n = nets.length + 1;
    nets.push(n);
    return (host: number) => `10.${Number.parseInt(run.slice(0, 2), 16)}.${n}.${host}`;
  };

  const makeAdmin = async (label: string) => {
    const email = `${label}.${run}@1minit.com`;
    const secret = generateTotpSecret();
    const passwordHash = await sharedPasswordHash();
    const factorId = crypto.randomUUID();
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Alert Admin',
          displayName: label,
          status: 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminMfaFactors).values({
        id: factorId,
        adminId: user!.id,
        kind: 'totp',
        label: 'Phone',
        totpSecretEnc: await cipher.encrypt(TOTP_SECRET_COLUMN, factorId, secret),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    return { email, secret, adminId, factorId };
  };
  type Admin = Awaited<ReturnType<typeof makeAdmin>>;

  /** An admin with a custom role holding `permissions` globally. */
  const manager = async (label: string, permissions = ['admins.manage']) => {
    const admin = await makeAdmin(label);
    await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${label}_${run}`.replace(/[^a-z]/g, (ch) =>
            /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
          ),
          name: 'Test alerts',
          description: 'Synthetic role for alert tests',
        })
        .returning({ id: adminRoles.id });
      testRoleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      await tx.insert(adminUserRoles).values({ adminId: admin.adminId, roleId: role!.id });
    });
    return admin;
  };

  const headers = (from: string, extra: Record<string, string> = {}) => ({
    'cf-connecting-ip': from,
    'idempotency-key': crypto.randomUUID(),
    ...extra,
  });

  const post = (path: string, body: unknown, from: string, extra: Record<string, string> = {}) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers(from, extra) },
      body: JSON.stringify(body),
    });

  const get = (path: string, from: string, cookie: string) =>
    app.request(`/admin/v1${path}`, { headers: { 'cf-connecting-ip': from, cookie } });

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');

  /** A wrong password, once its alert rules have run (they run after the answer, P-0914). */
  const wrongPassword = async (email: string, from: string) => {
    const res = await post('/auth/password', { email, password: 'not the passphrase' }, from);
    await alertsSettled();
    return res;
  };

  /**
   * A full sign-in. The clock moves a minute first, so each sign-in has a TOTP step of its own
   * (a step is used once, rule 12) and a session created after the last.
   */
  const signIn = async (admin: Admin, from: string, country?: string) => {
    clock = new Date(clock.getTime() + 60_000);
    // The admin edge Worker's header (TRX-185); a client's CF-IPCountry is never read.
    const extra: Record<string, string> = country ? { 'x-admin-edge-country': country } : {};
    const pending = cookiesOf(
      await post('/auth/password', { email: admin.email, password: PASSWORD }, from, extra),
    );
    const res = await post(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: totpCode(admin.secret, totpStep(clock)) },
      from,
      { ...extra, cookie: pending },
    );
    expect(res.status).toBe(204);
    const cookie = cookiesOf(res);
    const me = (await (await get('/me', from, cookie)).json()) as { session: { id: string } };
    return { cookie, sessionId: me.session.id, from };
  };

  const alertsOf = (adminId: string) =>
    database.db
      .select()
      .from(adminSecurityAlerts)
      .where(eq(adminSecurityAlerts.adminId, adminId))
      .orderBy(desc(adminSecurityAlerts.createdAt));

  const auditOf = (targetId: string) =>
    database.db
      .select({
        action: adminAuditLog.action,
        actorKind: adminAuditLog.actorKind,
        adminId: adminAuditLog.adminId,
        permissionKey: adminAuditLog.permissionKey,
        reason: adminAuditLog.reason,
        after: adminAuditLog.after,
      })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, targetId))
      .orderBy(adminAuditLog.id);

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    const access = createAdminAccess({
      appEnv: 'local',
      database,
      now: () => clock,
      sessionsEnded: async (adminId) => {
        ended.push(adminId);
      },
      alertRaised: async (alert) => {
        raised.push(alert);
      },
      logger: { warn: (message, fields) => warnings.push({ message, ...fields }) },
      signIn: {
        state: createMemorySignInState(),
        cipher,
        passkeys: createPasskeyVerifier('http://localhost:5173'),
        breach: { isBreached: () => Promise.resolve(false) },
        // Rule 8's floor is tested in sign-in.test.ts; here each wrong password would sleep 600 ms.
        passwordFloorMs: 0,
      },
    });
    alertsSettled = async () => {
      expect(await access.signIn!.securityAlerts.drain(10_000)).toBe(0);
    };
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
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        idempotency: createMemoryIdempotencyStore(),
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, signIn: access.signIn! },
      },
    });
  });

  afterAll(async () => {
    expect(warnings).toEqual([]);
    // The custom roles go, so the roles table holds the seeded roles only (the seed test lists
    // them). Admins keep their audit rows, which cannot be deleted; their e-mails are unique.
    if (testRoleIds.length > 0) {
      await withAdminTx(database, async (tx) => {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, testRoleIds));
        await tx
          .delete(adminRolePermissions)
          .where(inArray(adminRolePermissions.roleId, testRoleIds));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, testRoleIds));
      });
    }
    await database.close();
  });

  describe('a lock refuses sign-in (rule 23, on its own)', () => {
    test('while locked_until is ahead, both steps answer locked with the end; after it, sign-in works', async () => {
      const admin = await makeAdmin('al-lock');
      const net = nextNet();
      const until = new Date(clock.getTime() + 3_600_000);
      await withAdminTx(database, (tx) =>
        tx.update(adminUsers).set({ lockedUntil: until }).where(eq(adminUsers.id, admin.adminId)),
      );
      const refused = await post(
        '/auth/password',
        { email: admin.email, password: PASSWORD },
        net(1),
      );
      expect(refused.status).toBe(423);
      expect(((await refused.json()) as { until: string }).until).toBe(until.toISOString());
      const [attempt] = await database.db
        .select({ reason: adminLoginAttempts.failureReason })
        .from(adminLoginAttempts)
        .where(eq(adminLoginAttempts.adminId, admin.adminId))
        .orderBy(desc(adminLoginAttempts.id))
        .limit(1);
      expect(attempt?.reason).toBe('locked');

      // The lock set while a sign-in is between its steps stops the second step too.
      await withAdminTx(database, (tx) =>
        tx.update(adminUsers).set({ lockedUntil: null }).where(eq(adminUsers.id, admin.adminId)),
      );
      clock = new Date(clock.getTime() + 60_000);
      const pending = cookiesOf(
        await post('/auth/password', { email: admin.email, password: PASSWORD }, net(1)),
      );
      await withAdminTx(database, (tx) =>
        tx
          .update(adminUsers)
          .set({ lockedUntil: new Date(clock.getTime() + 60_000) })
          .where(eq(adminUsers.id, admin.adminId)),
      );
      const second = await post(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: totpCode(admin.secret, totpStep(clock)) },
        net(1),
        { cookie: pending },
      );
      expect(second.status).toBe(423);

      // A lock that has ended is no lock.
      await withAdminTx(database, (tx) =>
        tx
          .update(adminUsers)
          .set({ lockedUntil: new Date(clock.getTime() - 1000) })
          .where(eq(adminUsers.id, admin.adminId)),
      );
      await signIn(admin, net(1));
    });
  });

  describe('the edge country (TRX-121, TRX-185)', () => {
    test("the edge Worker's country goes on the attempt and the session; XX and T1 are unknown", async () => {
      const admin = await makeAdmin('al-country');
      const net = nextNet();
      const ng = await signIn(admin, net(1), 'ng');
      const xx = await signIn(admin, net(2), 'XX');
      const t1 = await signIn(admin, net(3), 'T1');
      const countries = await database.db
        .select({ id: adminSessions.id, country: adminSessions.ipCountry })
        .from(adminSessions)
        .where(inArray(adminSessions.id, [ng.sessionId, xx.sessionId, t1.sessionId]));
      const byId = new Map(countries.map((r) => [r.id, r.country]));
      expect(byId.get(ng.sessionId)).toBe('NG');
      expect(byId.get(xx.sessionId)).toBeNull();
      expect(byId.get(t1.sessionId)).toBeNull();
      const attempts = await database.db
        .select({ country: adminLoginAttempts.ipCountry })
        .from(adminLoginAttempts)
        .where(eq(adminLoginAttempts.adminId, admin.adminId))
        .orderBy(adminLoginAttempts.id);
      expect(attempts.map((a) => a.country)).toEqual(['NG', 'NG', null, null, null, null]);
    });

    test("a client's CF-IPCountry is ignored on admin routes (GAP-MOD01-58)", async () => {
      const admin = await makeAdmin('al-spoofed');
      const net = nextNet();
      clock = new Date(clock.getTime() + 60_000);
      const spoofed = { 'cf-ipcountry': 'NG' };
      const pending = cookiesOf(
        await post('/auth/password', { email: admin.email, password: PASSWORD }, net(1), spoofed),
      );
      const res = await post(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: totpCode(admin.secret, totpStep(clock)) },
        net(1),
        { ...spoofed, cookie: pending },
      );
      expect(res.status).toBe(204);
      const me = (await (await get('/me', net(1), cookiesOf(res))).json()) as {
        session: { id: string };
      };
      const [session] = await database.db
        .select({ country: adminSessions.ipCountry })
        .from(adminSessions)
        .where(eq(adminSessions.id, me.session.id));
      expect(session?.country).toBeNull();
      const attempts = await database.db
        .select({ country: adminLoginAttempts.ipCountry })
        .from(adminLoginAttempts)
        .where(eq(adminLoginAttempts.adminId, admin.adminId));
      expect(attempts.map((a) => a.country)).toEqual([null, null]);
    });
  });

  /** The N38 outbox rows of an alert (GAP-MOD01-07); the outbox adds the channel to the key. */
  const n38Of = (alertId: string) =>
    database.db.execute<{
      template_code: string;
      recipient_kind: string;
      channel: string;
      locale: string;
      recipient_ref_id: string | null;
      params: Record<string, unknown>;
      recipient_enc: Uint8Array;
    }>(sql`
      SELECT template_code, recipient_kind::text AS recipient_kind, channel::text AS channel,
             locale::text AS locale, recipient_ref_id::text AS recipient_ref_id, params,
             recipient_enc
      FROM notifications WHERE dedupe_key = ${`${alertMailKey(alertId)}:email`}`);

  describe('repeated failures and spray', () => {
    test('the fifth failure in the window raises one alert, with bell rows and the stream told', async () => {
      const boss = await manager('al-rep-boss');
      const admin = await makeAdmin('al-rep');
      const net = nextNet();
      for (let i = 0; i < 4; i++) await wrongPassword(admin.email, net(1));
      expect(await alertsOf(admin.adminId)).toHaveLength(0);
      await wrongPassword(admin.email, net(1));
      await wrongPassword(admin.email, net(1));
      const alerts = await alertsOf(admin.adminId);
      expect(alerts).toHaveLength(1);
      const alert = alerts[0]!;
      expect(alert.rule).toBe('repeated_failures');
      expect(alert.evidence).toEqual({ failures: 5, window_minutes: 15 });
      expect(alert.status).toBe('open');

      const bell = await database.db
        .select({
          adminId: adminNotifications.adminId,
          type: adminNotifications.type,
          priority: adminNotifications.priority,
          link: adminNotifications.link,
        })
        .from(adminNotifications)
        .where(eq(adminNotifications.dedupeKey, alert.id));
      expect(bell).toContainEqual({
        adminId: admin.adminId,
        type: 'security.alert',
        priority: 1,
        link: '/account/security',
      });
      expect(bell).toContainEqual({
        adminId: boss.adminId,
        type: 'security.alert',
        priority: 1,
        link: '/access/sessions',
      });
      const told = raised.find((r) => r.id === alert.id);
      expect(told?.recipients).toContain(admin.adminId);
      expect(told?.recipients).toContain(boss.adminId);
      expect((await auditOf(alert.id)).map((a) => [a.action, a.actorKind])).toEqual([
        ['security.alert.create', 'system'],
      ]);
      // N38 to the admin, the address sealed for their id; the managers have the bell only.
      const [mail, ...more] = await n38Of(alert.id);
      expect(more).toHaveLength(0);
      expect(mail).toMatchObject({
        template_code: 'N38',
        recipient_kind: 'admin',
        channel: 'email',
        locale: 'en',
        recipient_ref_id: admin.adminId,
        params: { alert_id: alert.id, rule: 'repeated_failures' },
      });
      const address = await cipher.decrypt(
        INVITE_RECIPIENT_COLUMN,
        admin.adminId,
        new Uint8Array(mail!.recipient_enc),
      );
      expect(new TextDecoder().decode(address)).toBe(admin.email.toLowerCase());
    });

    test('three e-mails failing from one /24 raise spray once, to managers only', async () => {
      const boss = await manager('al-spray-boss');
      const net = nextNet();
      await wrongPassword(`nobody.a.${run}@1minit.com`, net(1));
      await wrongPassword(`nobody.b.${run}@1minit.com`, net(2));
      const prefix = `${net(0)}/24`;
      const sprays = () =>
        database.db
          .select()
          .from(adminSecurityAlerts)
          .where(and(eq(adminSecurityAlerts.rule, 'spray')));
      const before = (await sprays()).filter((a) => a.ipPrefix === prefix);
      expect(before).toHaveLength(0);
      await wrongPassword(`nobody.c.${run}@1minit.com`, net(3));
      await wrongPassword(`nobody.d.${run}@1minit.com`, net(4));
      const after = (await sprays()).filter((a) => a.ipPrefix === prefix);
      expect(after).toHaveLength(1);
      expect(after[0]!.adminId).toBeNull();
      expect(after[0]!.evidence).toEqual({ emails: 3, window_minutes: 15 });
      const told = raised.find((r) => r.id === after[0]!.id);
      expect(told?.recipients).toContain(boss.adminId);
      // Spray names no admin: no N38.
      expect(await n38Of(after[0]!.id)).toHaveLength(0);
    });

    test('P-1355: a failure from an address inet does not take is refused as usual and raises no spray', async () => {
      const before = (
        await database.db
          .select()
          .from(adminSecurityAlerts)
          .where(eq(adminSecurityAlerts.rule, 'spray'))
      ).length;
      for (const who of ['a', 'b', 'c']) {
        await wrongPassword(`nobody.zone.${who}.${run}@1minit.com`, 'fe80::1%eth0');
      }
      const after = (
        await database.db
          .select()
          .from(adminSecurityAlerts)
          .where(eq(adminSecurityAlerts.rule, 'spray'))
      ).length;
      expect(after).toBe(before);
    });

    test('without the field key the alert is raised and its e-mail skipped and logged', async () => {
      const admin = await makeAdmin('al-nokey');
      const refusing = {
        encrypt: () => Promise.reject(new Error('no field key')),
        decrypt: () => Promise.reject(new Error('no field key')),
      };
      const seen: Record<string, unknown>[] = [];
      const raisedHere = await raiseAlert(
        database,
        { actorKind: 'system' },
        { rule: 'new_network', adminId: admin.adminId, ip: null, evidence: { synthetic: true } },
        createAlertMailer(refusing, {
          warn: (message, fields) => seen.push({ message, ...fields }),
        }),
      );
      expect(raisedHere).not.toBeNull();
      expect(await n38Of(raisedHere!.id)).toHaveLength(0);
      expect(seen).toEqual([
        { message: 'security alert e-mail not queued: no field key', alert_id: raisedHere!.id },
      ]);
      const [row] = await database.db.execute<{ after: Record<string, unknown> }>(sql`
        SELECT after FROM admin_audit_log
        WHERE action = 'security.alert.create' AND target_id = ${raisedHere!.id}`);
      expect(row!.after).toMatchObject({ emailed: false });
    });
  });

  describe('new network, new country and off-hours', () => {
    test('nothing on the first sign-in; a new /24 and a new country each raise their alert', async () => {
      const admin = await makeAdmin('al-new');
      const home = nextNet();
      const away = nextNet();
      await signIn(admin, home(1), 'NG');
      expect(await alertsOf(admin.adminId)).toHaveLength(0);
      await signIn(admin, home(2), 'NG');
      expect(await alertsOf(admin.adminId)).toHaveLength(0);
      const trip = await signIn(admin, away(1), 'GH');
      const rules = (await alertsOf(admin.adminId)).map((a) => a.rule).sort();
      expect(rules).toEqual(['new_country', 'new_network']);
      const country = (await alertsOf(admin.adminId)).find((a) => a.rule === 'new_country')!;
      expect(country.country).toBe('GH');
      expect(country.evidence).toEqual({ session_id: trip.sessionId, lookback_days: 90 });
      // An unknown country never raises new_country.
      await signIn(admin, away(2), 'XX');
      expect(await alertsOf(admin.adminId)).toHaveLength(2);
    });

    test('a super admin signing in between 00:00 and 05:00 Lagos time raises offhours_super_admin', async () => {
      const admin = await makeAdmin('al-night');
      const net = nextNet();
      const [role] = await database.db
        .select({ id: adminRoles.id })
        .from(adminRoles)
        .where(eq(adminRoles.key, 'super_admin'));
      const [grant] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminUserRoles)
          .values({ adminId: admin.adminId, roleId: role!.id })
          .returning({ id: adminUserRoles.id }),
      );
      try {
        const saved = clock;
        // 01:30 UTC is 02:30 in Lagos.
        clock = new Date('2026-12-08T01:30:00Z');
        try {
          await signIn(admin, net(1));
        } finally {
          clock = new Date(saved.getTime() + 3_600_000 * 24);
        }
        const [alert] = await alertsOf(admin.adminId);
        expect(alert?.rule).toBe('offhours_super_admin');
        expect(alert?.evidence).toMatchObject({ local_time: '02:31', tz: 'Africa/Lagos' });
        // In the day, nothing.
        await signIn(admin, net(1));
        expect(await alertsOf(admin.adminId)).toHaveLength(1);
      } finally {
        await withAdminTx(database, (tx) =>
          tx
            .update(adminUserRoles)
            .set({ revokedAt: new Date() })
            .where(eq(adminUserRoles.id, grant!.id)),
        );
      }
    });
  });

  /** An open alert on `admin`, written directly: the rules are tested above. */
  const openAlert = async (
    adminId: string | null,
    rule: 'new_country' | 'spray' = 'new_country',
  ) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminSecurityAlerts)
        .values({ rule, adminId, evidence: {} })
        .returning({ id: adminSecurityAlerts.id }),
    );
    return row!.id;
  };

  describe('GET /security-alerts', () => {
    test("your own for anyone; everyone's with admins.manage", async () => {
      const boss = await manager('al-list-boss');
      const admin = await makeAdmin('al-list');
      const other = await makeAdmin('al-list-other');
      const net = nextNet();
      const own = await openAlert(admin.adminId);
      const theirs = await openAlert(other.adminId);
      const a = await signIn(admin, net(1));
      const mine = (await (await get('/security-alerts?limit=100', a.from, a.cookie)).json()) as {
        items: { id: string }[];
      };
      expect(mine.items.map((i) => i.id)).toContain(own);
      expect(mine.items.map((i) => i.id)).not.toContain(theirs);
      const peek = (await (
        await get(`/security-alerts?admin_id=${other.adminId}`, a.from, a.cookie)
      ).json()) as { items: unknown[] };
      expect(peek.items).toHaveLength(0);

      const b = await signIn(boss, net(2));
      const all = (await (
        await get(`/security-alerts?admin_id=${other.adminId}&status=open`, b.from, b.cookie)
      ).json()) as { items: { id: string; status: string }[] };
      expect(all.items.map((i) => i.id)).toEqual([theirs]);
    });
  });

  /** The newest audit chain position; rows written after it have a higher `chain_seq`. */
  const chainNow = async () =>
    (
      await database.db.execute<{ seq: string | null }>(sql`
        SELECT max(chain_seq)::text AS seq FROM admin_audit_log`)
    )[0]?.seq ?? '0';

  /** Every action an admin wrote after a chain position, in chain order. */
  const auditSince = async (adminId: string, seq: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log
        WHERE admin_id = ${adminId}::uuid AND chain_seq > ${seq}::bigint
        ORDER BY chain_seq`)
    ).map((row) => row.action);

  describe('POST /security-alerts/{id}/respond', () => {
    test('"expected" closes your own alert; a second answer is 409', async () => {
      const admin = await makeAdmin('al-exp');
      const net = nextNet();
      const id = await openAlert(admin.adminId);
      const s = await signIn(admin, net(1));
      const res = await post(`/security-alerts/${id}/respond`, { answer: 'expected' }, s.from, {
        cookie: s.cookie,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; responded_by: string };
      expect(body.status).toBe('expected');
      expect(body.responded_by).toBe(admin.adminId);
      const again = await post(`/security-alerts/${id}/respond`, { answer: 'not_me' }, s.from, {
        cookie: s.cookie,
      });
      expect(again.status).toBe(409);
      expect((await auditOf(id)).map((a) => [a.action, a.after])).toEqual([
        ['security.alert.ack', { status: 'expected' }],
      ]);
    });

    test('"This wasn\'t me" locks, requires a new password, ends every session and opens an incident', async () => {
      const admin = await makeAdmin('al-notme');
      const net = nextNet();
      const id = await openAlert(admin.adminId);
      const elsewhere = await signIn(admin, net(1));
      const s = await signIn(admin, net(2));
      const at = new Date(clock);
      const beforeAnswer = await chainNow();
      const res = await post(`/security-alerts/${id}/respond`, { answer: 'not_me' }, s.from, {
        cookie: s.cookie,
      });
      expect(res.status).toBe(200);
      // MOD-01 API gate item 3: everything the answer wrote, exactly.
      expect(await auditSince(admin.adminId, beforeAnswer)).toEqual([
        'security.incident.create',
        'security.alert.ack',
      ]);
      // This session ended too, so its cookie is cleared.
      expect(res.headers.getSetCookie().some((c) => /=;|Max-Age=0/.test(c))).toBe(true);
      const body = (await res.json()) as { status: string; incident_id: string };
      expect(body.status).toBe('not_me');

      const [user] = await database.db
        .select({
          lockedUntil: adminUsers.lockedUntil,
          lockedAt: adminUsers.lockedAt,
          lockedBy: adminUsers.lockedBy,
          lockReason: adminUsers.lockReason,
          lockIncidentId: adminUsers.lockIncidentId,
          passwordChangeRequired: adminUsers.passwordChangeRequired,
        })
        .from(adminUsers)
        .where(eq(adminUsers.id, admin.adminId));
      expect(user).toEqual({
        lockedUntil: new Date(at.getTime() + 24 * 3_600_000),
        lockedAt: at,
        lockedBy: admin.adminId,
        lockReason: 'security_alert',
        lockIncidentId: body.incident_id,
        passwordChangeRequired: true,
      });
      const live = await database.db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(and(eq(adminSessions.adminId, admin.adminId), isNull(adminSessions.revokedAt)));
      expect(live).toHaveLength(0);
      expect(ended).toContain(admin.adminId);
      expect((await get('/me', elsewhere.from, elsewhere.cookie)).status).toBe(401);

      const [incident] = await database.db
        .select()
        .from(securityIncidents)
        .where(eq(securityIncidents.id, body.incident_id));
      expect(incident).toMatchObject({
        title: 'Admin account reported compromised',
        severity: 2,
        category: 'account_takeover',
        status: 'open',
        ownerAdminId: null,
        createdBy: admin.adminId,
        links: [{ kind: 'security_alert', id }],
      });
      // P-1352 (TRX-1127): the stored link is one the incident register can answer.
      for (const link of incident!.links as Record<string, unknown>[]) {
        expect(IncidentLinkViewSchema.safeParse(incidentLinkView(link)).success).toBe(true);
      }
      expect(incident!.publicRef).toMatch(/^SI-\d{4,}$/);
      expect((await auditOf(body.incident_id)).map((a) => a.action)).toEqual([
        'security.incident.create',
      ]);
      const [ack] = await auditOf(id);
      expect(ack).toMatchObject({
        action: 'security.alert.ack',
        actorKind: 'admin',
        adminId: admin.adminId,
        permissionKey: null,
      });
      expect(ack!.after).toMatchObject({ status: 'not_me', incident_id: body.incident_id });

      // The account stays locked: a new sign-in is refused until the lock ends.
      const again = await post(
        '/auth/password',
        { email: admin.email, password: PASSWORD },
        net(3),
      );
      expect(again.status).toBe(423);
    });

    test("another admin's alert: 404 without admins.manage; with it, not_me needs a reason and step-up", async () => {
      const boss = await manager('al-boss');
      const plain = await makeAdmin('al-plain');
      const target = await makeAdmin('al-target');
      const net = nextNet();
      const id = await openAlert(target.adminId);
      const p = await signIn(plain, net(1));
      const hidden = await post(`/security-alerts/${id}/respond`, { answer: 'expected' }, p.from, {
        cookie: p.cookie,
      });
      expect(hidden.status).toBe(404);

      const b = await signIn(boss, net(2));
      const noReason = await post(`/security-alerts/${id}/respond`, { answer: 'not_me' }, b.from, {
        cookie: b.cookie,
      });
      expect(noReason.status).toBe(422);
      // Step-up older than the window.
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 3_600_000) })
          .where(eq(adminSessions.id, b.sessionId)),
      );
      const stale = await post(
        `/security-alerts/${id}/respond`,
        { answer: 'not_me', reason: 'Target confirmed by phone' },
        b.from,
        { cookie: b.cookie },
      );
      expect(stale.status).toBe(403);

      expect(((await stale.json()) as { reason: string }).reason).toBe('reauth_required');
      await withAdminTx(database, (tx) =>
        tx.update(adminSessions).set({ reauthAt: clock }).where(eq(adminSessions.id, b.sessionId)),
      );
      const beforeAnswer = await chainNow();
      const done = await post(
        `/security-alerts/${id}/respond`,
        { answer: 'not_me', reason: 'Target confirmed by phone' },
        b.from,
        { cookie: b.cookie },
      );
      expect(done.status).toBe(200);
      expect(await auditSince(boss.adminId, beforeAnswer)).toEqual([
        'security.incident.create',
        'security.alert.ack',
      ]);
      // The manager's own session is not the target's: it stays.
      expect(done.headers.getSetCookie()).toEqual([]);
      const [ack] = await auditOf(id);
      expect(ack).toMatchObject({
        action: 'security.alert.ack',
        adminId: boss.adminId,
        permissionKey: 'admins.manage',
        reason: 'Target confirmed by phone',
      });
    });

    test('"expected" on another admin\'s alert needs a reason and step-up too (TRX-121 (7))', async () => {
      const boss = await manager('al-exp-boss');
      const target = await makeAdmin('al-exp-target');
      const net = nextNet();
      const id = await openAlert(target.adminId);
      const b = await signIn(boss, net(1));
      const answer = (body: Record<string, unknown>) =>
        post(`/security-alerts/${id}/respond`, body, b.from, { cookie: b.cookie });

      const noReason = await answer({ answer: 'expected' });
      expect(noReason.status).toBe(422);

      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 3_600_000) })
          .where(eq(adminSessions.id, b.sessionId)),
      );
      const stale = await answer({ answer: 'expected', reason: 'Target travelling, confirmed' });
      expect(stale.status).toBe(403);
      expect(((await stale.json()) as { reason: string }).reason).toBe('reauth_required');

      await withAdminTx(database, (tx) =>
        tx.update(adminSessions).set({ reauthAt: clock }).where(eq(adminSessions.id, b.sessionId)),
      );
      const done = await answer({ answer: 'expected', reason: 'Target travelling, confirmed' });
      expect(done.status).toBe(200);
      expect(((await done.json()) as { status: string }).status).toBe('expected');
      expect(await auditOf(id)).toEqual([
        expect.objectContaining({
          action: 'security.alert.ack',
          adminId: boss.adminId,
          permissionKey: 'admins.manage',
          reason: 'Target travelling, confirmed',
          after: { status: 'expected' },
        }),
      ]);
    });

    test('a spray alert names no admin: "This wasn\'t me" on it is 409', async () => {
      const boss = await manager('al-spray-ans');
      const net = nextNet();
      const id = await openAlert(null, 'spray');
      const b = await signIn(boss, net(1));
      const res = await post(
        `/security-alerts/${id}/respond`,
        { answer: 'not_me', reason: 'Checking the network' },
        b.from,
        { cookie: b.cookie },
      );
      expect(res.status).toBe(409);
      const [row] = await database.db
        .select({ status: adminSecurityAlerts.status })
        .from(adminSecurityAlerts)
        .where(eq(adminSecurityAlerts.id, id));
      expect(row?.status).toBe('open');
    });
  });

  describe('audit.appended (GAP-MOD01-05 (e))', () => {
    test('listeners hear the rows of a committed transaction, never of a rolled-back one', async () => {
      const heard: AuditAppended[][] = [];
      const stop = onAuditCommitted((rows) => heard.push(rows));
      try {
        const admin = await makeAdmin('al-appended');
        const context = { actorKind: 'admin' as const, adminId: admin.adminId };
        await withAuditedAdminTx(database, context, async (_tx, audit) => {
          await audit({
            action: 'admin.test.first',
            targetType: 'admin_user',
            targetId: admin.adminId,
          });
          await audit({
            action: 'admin.test.second',
            targetType: 'admin_user',
            targetId: admin.adminId,
          });
        });
        expect(heard).toHaveLength(1);
        expect(heard[0]!.map((r) => r.action)).toEqual(['admin.test.first', 'admin.test.second']);
        expect(typeof heard[0]![0]!.id).toBe('number');
        await withAuditedAdminTx(database, context, async (_tx, audit) => {
          await audit({ action: 'admin.test.third', targetType: 'admin_user' });
          throw new Error('roll back');
        }).catch(() => undefined);
        expect(heard).toHaveLength(1);
      } finally {
        stop();
      }
    });
  });
});
