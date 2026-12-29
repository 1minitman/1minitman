import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminNotifications,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { createApp, type AppDeps } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import {
  TEST_COUNTRY_CODES,
  TEST_DIAL_CODE,
  TEST_JOB_PREFIX,
  TEST_SECRET_REF_PREFIX,
} from '@1minitman/db/test-support';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import type { AdminEventInput } from '../../platform/realtime';
import {
  createAdminAccess,
  createApprovalEngine,
  createApprovalRegistry,
  type AdminAccess,
} from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  configChangedEvent,
  createPlatformAdminRepository,
  QueueUnavailableError,
  registerPlatformExecutors,
  VENDOR_ROTATE_NOTIFICATION,
} from './index';
import { PgBoss } from 'pg-boss';

// MOD-02-API-06 on PostgreSQL: rate limits, markets, vendors, webhook health and jobs (rules 15–17,
// 23; GAP-MOD02-24 to GAP-MOD02-29, TRX-136), the approval executors on the MOD-01 engine, and the
// production trigger on rate_limit_policies, vendor_settings, countries and cities (rule 5),
// including a city created through it (GAP-MOD02-28). Rows this file creates carry the run id and
// are removed afterwards; the seeded rows it changes are put back.

const url = process.env.ADMIN_DATABASE_URL;
const queueUrl = process.env.QUEUE_DATABASE_URL;
// P-0959: the worker's login stands in for one without the queue (only app_admin_api reads
// pgboss.job); the member login no longer reads worker_jobs at all (migration 0267).
const blindUrl = process.env.WORKER_DATABASE_URL;

describe.skipIf(!url || !queueUrl || !blindUrl)('the platform admin API on PostgreSQL', () => {
  let database: Database;
  let production: Database;
  let queue: Database;
  let blindDatabase: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  let appDeps: AppDeps;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  let publishes = 0;
  // config.changed events, by admin (GAP-MOD02-34).
  const news: { adminId: string; event: AdminEventInput }[] = [];
  /** A user-assigned ISO code no seed uses, chosen in beforeAll. */
  let iso = '';
  const policy = 'reports.user';
  let policyBefore: Record<string, unknown> = {};
  const vendor = 'daily';
  // The worker's catalogue test and the db seeds test leave out rows named with TEST_JOB_PREFIX;
  // with any other name, these rows change their count of the seeded jobs while the suites share
  // a database.
  const jobOk = `${TEST_JOB_PREFIX}cfgjobs_${letters}.ok`;
  const jobNo = `${TEST_JOB_PREFIX}cfgjobs_${letters}.no`;
  const runIds = { done: crypto.randomUUID(), failed: crypto.randomUUID() };

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let decider: Who;
  let superAdmin: Who;
  let bare: Who;

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `p_${key}_${letters}`, name: `Test ${key}`, description: 'platform test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId?: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Platform Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (roleId) {
        await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      }
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'platform-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const rows = async (db: Database, query: ReturnType<typeof sql>) =>
    (await db.db.execute(query)) as unknown as Record<string, unknown>[];

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    production = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'production', max: 2 });
    queue = createDatabase({ url: queueUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    // The pgboss tables and functions are made by pg-boss when it starts, as the worker does; this
    // suite may run before the worker's (or with no worker at all, as on CI), so it starts pg-boss
    // itself once, with nothing scheduled or supervised. `pnpm db:roles` made the schema.
    const boss = new PgBoss({
      connectionString: queueUrl ?? '',
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    await boss.start();
    await boss.stop({ graceful: false });
    // The one queue grant of roles.sql (TRX-136), which lands on the `pnpm db:roles` after
    // pg-boss first made pgboss.job; made here as the queue's own login, as roles.sql makes it.
    await queue.db.execute(sql`GRANT SELECT ON pgboss.job TO app_admin_api`);
    blindDatabase = createDatabase({
      url: blindUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    access = createAdminAccess({ appEnv: 'local', database });
    registerPlatformExecutors(
      access.approvalRegistry,
      () => {
        publishes += 1;
        return Promise.resolve();
      },
      (adminId, event) => {
        news.push({ adminId, event });
        return Promise.resolve();
      },
    );
    const all = [
      'security.rate_limits',
      'config.markets',
      'config.vendors',
      'network.read',
      'jobs.read',
      'jobs.run',
    ];
    editor = await makeAdmin('editor', await role('edits', all));
    decider = await makeAdmin('decider', await role('decides', ['approvals.decide', ...all]));
    const [superRole] = await database.db
      .select({ id: adminRoles.id })
      .from(adminRoles)
      .where(eq(adminRoles.key, 'super_admin'));
    superAdmin = await makeAdmin('super', superRole?.id);
    bare = await makeAdmin('bare');

    const taken = new Set(
      (await rows(database, sql`SELECT iso2::text AS iso2 FROM countries`)).map((r) => r.iso2),
    );
    // A code from the reserved test range, so the db seeds test leaves it out (P-0185).
    iso = TEST_COUNTRY_CODES.find((code) => !taken.has(code)) ?? '';
    [policyBefore = {}] = await rows(
      database,
      sql`SELECT max_requests, window_seconds, lockout_seconds, is_active
            FROM rate_limit_policies WHERE key = ${policy}`,
    );
    await withAdminTx(database, async (tx) => {
      // Secret metadata on one vendor: the API shows the version and last four, never the ref.
      await tx.execute(sql`
        UPDATE vendor_settings SET secret_ref = ${`${TEST_SECRET_REF_PREFIX}${letters}`}, secret_version = 'v1',
               secret_last4 = 'ab12' WHERE vendor = ${vendor}`);
      await tx.execute(sql`
        INSERT INTO vendor_health_checks (vendor, checked_at, ok, latency_ms)
        VALUES (${vendor}, now() - interval '2 minutes', true, 80),
               (${vendor}, now() - interval '1 minute', false, NULL)`);
      await tx.execute(sql`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status,
                                    attempts, received_at, attempt_log)
        VALUES ('termii', ${`t1-${run}`}, 'test', true, '{}', 'processed', 1, now() - interval '1 hour', '[]'),
               ('termii', ${`t2-${run}`}, 'test', true, '{}', 'failed', 3, now() - interval '2 hours', '[]'),
               ('termii', ${`t3-${run}`}, 'test', true, '{}', 'received', 0, now() - interval '3 days', '[]'),
               ('termii', ${`t4-${run}`}, 'test', false, '{}', 'ignored', 0, now() - interval '5 hours', '[]')`);
      await tx.execute(sql`
        INSERT INTO worker_jobs (name, schedule, description, run_now_allowed, is_destructive,
                                 is_active)
        VALUES (${jobOk}, 'test', 'MOD-02-API-06 platform test', true, false, true),
               (${jobNo}, 'test', 'MOD-02-API-06 platform test', false, true, true)`);
    });
    // Two runs in the queue, written as the queue's own login (the admin API only reads it).
    await queue.db.execute(sql`SELECT pgboss.create_queue(${jobOk}, '{"policy":"standard"}')`);
    await queue.db.execute(sql`
      INSERT INTO pgboss.job (id, name, data, state, created_on, started_on, completed_on, output)
      VALUES (${runIds.done}::uuid, ${jobOk}, '{}', 'completed', now() - interval '2 hours',
              now() - interval '2 hours', now() - interval '2 hours' + interval '1500 ms', NULL),
             (${runIds.failed}::uuid, ${jobOk}, '{"member":"x"}', 'failed', now() - interval '1 hour',
              now() - interval '1 hour', now() - interval '1 hour' + interval '2 seconds',
              '{"message":"boom","stack":"Error: boom at job.ts:1"}')`);

    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    appDeps = {
      ...base,
      surfaces: {
        ...surfaces,
        platformAdmin: { repository: createPlatformAdminRepository(database) },
      },
    };
    app = createApp(appDeps);
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        UPDATE rate_limit_policies
           SET max_requests = ${policyBefore.max_requests as number},
               window_seconds = ${policyBefore.window_seconds as number},
               lockout_seconds = ${(policyBefore.lockout_seconds as number | null) ?? null},
               is_active = ${policyBefore.is_active as boolean}, approval_id = NULL
         WHERE key = ${policy}`);
      await tx.execute(sql`
        UPDATE vendor_settings SET settings = '{}', webhook_url = NULL, secret_ref = NULL,
               secret_version = NULL, secret_last4 = NULL, rotation_due_at = NULL,
               approval_id = NULL WHERE vendor = ${vendor}`);
      await tx.execute(sql`DELETE FROM vendor_health_checks WHERE vendor = ${vendor}`);
      await tx.execute(sql`DELETE FROM webhook_events WHERE event_id LIKE ${`%-${run}`}`);
      await tx.execute(sql`DELETE FROM cities WHERE country = ${iso}`);
      await tx.execute(sql`DELETE FROM countries WHERE iso2 = ${iso}`);
      await tx.execute(sql`DELETE FROM job_run_requests WHERE job_name IN (${jobOk}, ${jobNo})`);
      await tx.execute(sql`DELETE FROM worker_jobs WHERE name IN (${jobOk}, ${jobNo})`);
      await tx.delete(adminNotifications).where(inArray(adminNotifications.adminId, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await queue.db.execute(sql`SELECT pgboss.delete_queue(${jobOk})`);
    await Promise.all([database.close(), production.close(), queue.close(), blindDatabase.close()]);
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) =>
    target.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const reason = 'a synthetic platform change for the test';
  const etagOf = async (path: string) =>
    (await call(editor, 'GET', path)).headers.get('etag') ?? '';
  const approve = async (res: Response) => {
    expect(res.status).toBe(202);
    const id = (await json(res)).approval_id as string;
    const result = await access.approvals.approve(actor(decider), id, null);
    expect(result).toMatchObject({ ok: true });
    return id;
  };
  /**
   * The super admin's bell rows behind one console link (GAP-MOD02-34) that name one key: rate
   * limits and vendors link to their list page, with no key in the link (P-1105).
   */
  const bellOf = async (link: string, key: string) =>
    (
      await database.db
        .select({ type: adminNotifications.type, title: adminNotifications.title })
        .from(adminNotifications)
        .where(
          and(
            eq(adminNotifications.adminId, superAdmin.adminId),
            eq(adminNotifications.link, link),
          ),
        )
        .orderBy(adminNotifications.createdAt)
    ).filter((row) => row.title.endsWith(` ${key}`));
  /** The config.changed events the super admin got for one key. */
  const newsOf = (key: string) =>
    news
      .filter(
        (item) =>
          item.adminId === superAdmin.adminId && (item.event.data as { key: string }).key === key,
      )
      .map((item) => item.event);
  const auditActions = async (approvalId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.approvalId, approvalId))
    ).map((row) => row.action);
  const lastAudit = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, after: adminAuditLog.after })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(desc(adminAuditLog.chainSeq))
        .limit(1)
    )[0];
  const patch = async (path: string, body: unknown, who = editor) =>
    call(who, 'PATCH', path, body, { 'if-match': await etagOf(path) });

  describe('rate limits (rule 15, GAP-MOD02-26)', () => {
    test('list and one policy, with its ETag', async () => {
      const page = await json(await call(editor, 'GET', '/security/rate-limits?limit=100'));
      const keys = (page.items as { key: string }[]).map((item) => item.key);
      expect(keys).toEqual([...keys].sort());
      expect(keys).toContain('otp.send');
      const res = await call(editor, 'GET', `/security/rate-limits/${policy}`);
      expect(res.headers.get('etag')).toMatch(/^"\d+"$/);
      expect((await call(editor, 'GET', '/security/rate-limits/no.such')).status).toBe(404);
      expect((await call(bare, 'GET', '/security/rate-limits')).status).toBe(403);
    });

    test('a change needs If-Match, a field and an approval; approved, every instance reloads', async () => {
      const path = `/security/rate-limits/${policy}`;
      expect((await call(editor, 'PATCH', path, { max_requests: 7, reason })).status).toBe(428);
      expect(
        (await call(editor, 'PATCH', path, { max_requests: 7, reason }, { 'if-match': '"1"' }))
          .status,
      ).toBe(412);
      expect((await patch(path, { reason })).status).toBe(422);
      expect((await patch(path, { max_requests: 0, reason })).status).toBe(422);
      expect((await patch(path, { scope: 'ip', reason })).status).toBe(422);
      const before = publishes;
      const id = await approve(
        await patch(path, { max_requests: 7, lockout_seconds: null, reason }),
      );
      expect(await auditActions(id)).toContain('security.rate_limit.update');
      const row = await json(await call(editor, 'GET', path));
      expect(row).toMatchObject({ max_requests: 7, lockout_seconds: null, approval_id: id });
      expect(publishes).toBe(before + 1);
      // GAP-MOD02-34: the super admins' bell, then config.changed after commit.
      expect(await bellOf('/platform/rate-limits', policy)).toEqual([
        {
          type: 'security.rate_limit.update',
          title: `Config change approved: rate_limit ${policy}`,
        },
      ]);
      expect(newsOf(policy)).toEqual([
        configChangedEvent({
          kind: 'rate_limit',
          key: policy,
          action: 'security.rate_limit.update',
        }),
      ]);
    });
  });

  describe('vendors (rule 16, GAP-MOD02-25, GAP-MOD02-27)', () => {
    test('cards show secret metadata and health, never a secret or where it is', async () => {
      const res = await call(editor, 'GET', '/config/vendors?limit=100');
      const text = await res.clone().text();
      expect(text).not.toContain('secret_ref');
      expect(text).not.toContain('vault://');
      const items = (await json(res)).items as Record<string, unknown>[];
      expect(items.length).toBeGreaterThanOrEqual(13);
      const daily = items.find((item) => item.vendor === vendor);
      expect(daily).toMatchObject({ secret_version: 'v1', secret_last4: 'ab12' });
      expect(daily?.health).toMatchObject({ status: 'failing', checks_24h: 2, ok_rate_24h: 0.5 });
      const posthog = items.find((item) => item.vendor === 'posthog');
      expect((posthog?.health as { status: string }).status).toBe('not_monitored');
      expect((await call(editor, 'GET', '/config/vendors/nope')).status).toBe(422);
    });

    test('a secret-like key at any depth is refused before approval', async () => {
      const path = `/config/vendors/${vendor}`;
      const res = await patch(path, { settings: { region: { api_key: 'x' } }, reason });
      expect(res.status).toBe(422);
      expect(JSON.stringify(await json(res))).toContain('settings.region.api_key');
      expect((await patch(path, { webhook_url: 'http://example.test/x', reason })).status).toBe(
        422,
      );
    });

    test('settings are replaced whole once approved', async () => {
      const path = `/config/vendors/${vendor}`;
      const id = await approve(
        await patch(path, {
          settings: { plan: 'test', regions: ['eu'] },
          webhook_url: 'https://example.test/daily',
          reason,
        }),
      );
      expect(await auditActions(id)).toContain('config.vendor.update');
      expect(await json(await call(editor, 'GET', path))).toMatchObject({
        settings: { plan: 'test', regions: ['eu'] },
        webhook_url: 'https://example.test/daily',
      });
    });

    test('a rotation request marks the secret due and tells the super admins', async () => {
      const res = await call(editor, 'POST', `/config/vendors/${vendor}/rotate-secret`, { reason });
      const id = await approve(res);
      expect(await auditActions(id)).toContain('config.vendor.rotate');
      const card = await json(await call(editor, 'GET', `/config/vendors/${vendor}`));
      expect(card.rotation_due_at).not.toBeNull();
      expect(card.secret_last4).toBe('ab12');
      // One bell row, with the rotation's own title, and config.changed (GAP-MOD02-25, -34).
      const bell = (await bellOf('/platform/vendors', vendor)).filter(
        (row) => row.type === VENDOR_ROTATE_NOTIFICATION,
      );
      expect(bell).toEqual([
        { type: VENDOR_ROTATE_NOTIFICATION, title: `Secret rotation approved: ${vendor}` },
      ]);
      expect(
        newsOf(vendor).filter(
          (event) => (event.data as { action: string }).action === 'config.vendor.rotate',
        ),
      ).toEqual([
        configChangedEvent({ kind: 'vendor', key: vendor, action: 'config.vendor.rotate' }),
      ]);
      const audit = await lastAudit(vendor);
      expect(JSON.stringify(audit)).not.toContain('vault://');
    });

    test('rule 16: no vendor secret reaches a log line, an answer or an audit row', async () => {
      // A known secret under the vendor-shaped keys the database refuses, and the row's own
      // vault reference, driven through a refused write, an approved write and a rotation with
      // every logger in the process at debug and captured.
      const secret = `canary-${letters}-not-a-real-secret`;
      const ref = `${TEST_SECRET_REF_PREFIX}${letters}`;
      const lines: string[] = [];
      const capture = (...args: unknown[]) => {
        lines.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
        );
      };
      const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((method) =>
        spyOn(console, method).mockImplementation(capture),
      );
      const loud = createApp({ ...appDeps, logger: createLogger('debug') });
      const path = `/config/vendors/${vendor}`;
      const started = new Date();
      const answers: string[] = [];
      try {
        for (const settings of [
          { api_key: secret },
          { region: { webhook_secret: secret } },
          { smtp: [{ smtp_password: secret }] },
        ]) {
          const res = await call(
            editor,
            'PATCH',
            path,
            { settings, reason },
            { 'if-match': await etagOf(path) },
            loud,
          );
          expect(res.status).toBe(422);
          answers.push(await res.text());
        }
        const updated = await call(
          editor,
          'PATCH',
          path,
          { settings: { plan: 'scan', regions: ['eu'] }, reason },
          { 'if-match': await etagOf(path) },
          loud,
        );
        const updatedBody = await updated.text();
        answers.push(updatedBody);
        await approve(new Response(updatedBody, { status: updated.status }));
        const rotated = await call(editor, 'POST', `${path}/rotate-secret`, { reason }, {}, loud);
        const rotatedBody = await rotated.text();
        answers.push(rotatedBody);
        await approve(new Response(rotatedBody, { status: rotated.status }));
        answers.push(await (await call(editor, 'GET', path, undefined, {}, loud)).text());
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      // The scan saw the requests: an empty capture would prove nothing.
      // Six requests, each logged as its route (three refusals, two approvals asked, one read).
      expect(
        lines.filter((line) => line.includes('"path":"/admin/v1/config/vendors/:vendor')).length,
      ).toBe(6);
      for (const text of [...lines, ...answers]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(ref);
      }
      const audit = await database.db
        .select({
          action: adminAuditLog.action,
          before: adminAuditLog.before,
          after: adminAuditLog.after,
        })
        .from(adminAuditLog)
        .where(and(eq(adminAuditLog.targetId, vendor), gte(adminAuditLog.createdAt, started)));
      // Each approved change leaves its request row and its applied row; the refusals none.
      expect(audit.map((row) => row.action).sort()).toEqual([
        'config.vendor.rotate',
        'config.vendor.rotate.request',
        'config.vendor.update',
        'config.vendor.update.request',
      ]);
      for (const row of audit) {
        const text = JSON.stringify(row);
        expect(text).not.toContain(secret);
        expect(text).not.toContain(ref);
      }
      const rotation = audit.find((row) => row.action === 'config.vendor.rotate');
      expect((rotation?.before as Record<string, unknown>).secret_last4).toBe('[secret]');
    });
  });

  describe('markets (rule 23, GAP-MOD02-28, GAP-MOD02-29)', () => {
    const country = () => ({
      iso2: iso,
      name_key: `country.${iso.toLowerCase()}`,
      dial_code: TEST_DIAL_CODE,
      is_launch_market: false,
      allows_international: true,
      default_locale: 'en',
      timezone_default: 'Africa/Lagos',
      reason,
    });

    test('a country is added once approved; ISO codes are unique', async () => {
      expect(
        (
          await call(editor, 'POST', '/config/markets/countries', {
            ...country(),
            timezone_default: 'Mars/Base',
          })
        ).status,
      ).toBe(422);
      const id = await approve(await call(editor, 'POST', '/config/markets/countries', country()));
      expect(await auditActions(id)).toContain('config.market.country.create');
      expect(
        await json(await call(editor, 'GET', `/config/markets/countries/${iso}`)),
      ).toMatchObject({
        iso2: iso,
        emergency_number: null,
        default_market_status: null,
      });
      expect((await call(editor, 'POST', '/config/markets/countries', country())).status).toBe(409);
      const list = await json(await call(editor, 'GET', '/config/markets/countries?limit=100'));
      const ng = (list.items as { iso2: string; emergency_number: string }[]).find(
        (c) => c.iso2 === 'NG',
      );
      expect(ng?.emergency_number).toBe('112');
    });

    test('a city opened where no emergency number is verified warns, and still asks', async () => {
      const body = {
        country: iso,
        name: 'Testville',
        ascii_name: `testville_${letters}`,
        latitude: 6.5,
        longitude: 3.4,
        timezone: 'Africa/Lagos',
        market_status: 'beta',
        reason,
      };
      const res = await call(editor, 'POST', '/config/markets/cities', body);
      expect(res.status).toBe(202);
      const accepted = await json(res);
      expect(accepted.warnings).toEqual([
        { code: 'emergency_number_unverified', detail: `${iso} has no verified emergency number` },
      ]);
      const approved = await access.approvals.approve(
        actor(decider),
        accepted.approval_id as string,
        null,
      );
      expect(approved).toMatchObject({ ok: true });
      const cities = await json(await call(editor, 'GET', `/config/markets/cities?country=${iso}`));
      const city = (cities.items as Record<string, unknown>[])[0];
      expect(city).toMatchObject({
        name: 'Testville',
        market_status: 'beta',
        latitude: 6.5,
        longitude: 3.4,
      });
      // GAP-MOD02-28: the approval names the row it created.
      const [approval] = await rows(
        database,
        sql`SELECT target_id FROM admin_approvals WHERE id = ${accepted.approval_id as string}::uuid`,
      );
      expect(approval?.target_id).toBe(String(city?.id));
      expect((await call(editor, 'POST', '/config/markets/cities', body)).status).toBe(409);
      expect(
        (
          await call(editor, 'POST', '/config/markets/cities', {
            ...body,
            country: 'QA',
            ascii_name: 'x',
          })
        ).status,
      ).toBe(422);
    });

    test('verifying the emergency number records who and when; a new number clears it', async () => {
      const path = `/config/markets/countries/${iso}`;
      expect((await patch(path, { verify_emergency_number: true, reason })).status).toBe(422);
      await approve(
        await patch(path, { emergency_number: '911', verify_emergency_number: true, reason }),
      );
      expect(await json(await call(editor, 'GET', path))).toMatchObject({
        emergency_number: '911',
        emergency_number_verified_by: editor.adminId,
      });
      await approve(await patch(path, { emergency_number: '999', reason }));
      expect(await json(await call(editor, 'GET', path))).toMatchObject({
        emergency_number: '999',
        emergency_number_verified_by: null,
        emergency_number_verified_at: null,
      });
      await approve(await patch(path, { verify_emergency_number: true, reason }));
    });

    test('a city moved to live warns only while the number is unverified', async () => {
      const cities = await json(await call(editor, 'GET', `/config/markets/cities?country=${iso}`));
      const id = (cities.items as { id: number }[])[0]?.id;
      const path = `/config/markets/cities/${id}`;
      expect((await patch(path, { latitude: 1, reason })).status).toBe(422);
      const res = await patch(path, {
        market_status: 'live',
        latitude: 6.6,
        longitude: 3.5,
        reason,
      });
      expect(res.status).toBe(202);
      const accepted = await json(res);
      expect(accepted.warnings).toEqual([]);
      const approvalId = accepted.approval_id as string;
      expect(await access.approvals.approve(actor(decider), approvalId, null)).toMatchObject({
        ok: true,
      });
      expect((await auditActions(approvalId)).sort()).toEqual([
        'approval.approve',
        'approval.execute',
        'config.market.city.update',
        'config.market.city.update.request',
      ]);
      expect(await json(await call(editor, 'GET', path))).toMatchObject({
        market_status: 'live',
        latitude: 6.6,
      });
      expect((await call(editor, 'GET', '/config/markets/cities/999999999')).status).toBe(404);
      const filtered = await json(
        await call(editor, 'GET', '/config/markets/cities?market_status=live&limit=100'),
      );
      expect(
        (filtered.items as { market_status: string }[]).every((c) => c.market_status === 'live'),
      ).toBe(true);
    });
  });

  describe('webhook health', () => {
    test('every provider, counts over 24 hours, the oldest waiting and the last bad signature', async () => {
      const health = await json(await call(editor, 'GET', '/config/webhooks/health'));
      expect(health.window_hours).toBe(24);
      const providers = health.providers as Record<string, unknown>[];
      expect(providers).toHaveLength(12);
      const termii = providers.find((p) => p.provider === 'termii');
      expect(termii?.received as number).toBeGreaterThanOrEqual(3);
      expect(termii?.processed as number).toBeGreaterThanOrEqual(1);
      expect(termii?.failed as number).toBeGreaterThanOrEqual(1);
      expect(termii?.oldest_unprocessed_at).not.toBeNull();
      expect(termii?.last_signature_failure_at).not.toBeNull();
      expect((await call(bare, 'GET', '/config/webhooks/health')).status).toBe(403);
    });
  });

  describe('jobs (rule 17, GAP-MOD02-24)', () => {
    test('the catalogue with the last run, counts and a waiting request', async () => {
      const page = await json(await call(editor, 'GET', '/jobs?limit=100'));
      const job = (page.items as Record<string, unknown>[]).find((item) => item.name === jobOk);
      expect(job).toMatchObject({
        runs_available: true,
        run_now_allowed: true,
        pending_request: null,
      });
      expect((job?.last_run as { id: string }).id).toBe(runIds.failed);
      expect(job?.counts_24h).toMatchObject({ completed: 1, failed: 1, active: 0 });
    });

    test('runs newest first, with the failure message only', async () => {
      const page = await json(await call(editor, 'GET', `/jobs/${jobOk}/runs?limit=25`));
      const [failed, done] = page.items as Record<string, unknown>[];
      expect(failed).toMatchObject({
        id: runIds.failed,
        state: 'failed',
        error: 'boom',
        duration_ms: 2000,
      });
      expect(done).toMatchObject({ id: runIds.done, error: null, duration_ms: 1500 });
      expect(JSON.stringify(page)).not.toContain('job.ts');
      expect(JSON.stringify(page)).not.toContain('member');
      // The cursor, one run per page (the HTTP sizes are 25, 50 and 100).
      const repository = createPlatformAdminRepository(database);
      const one = await repository.jobRuns(jobOk, { limit: 1 });
      expect(one?.items.map((item) => item.id)).toEqual([runIds.failed]);
      const two = await repository.jobRuns(jobOk, { limit: 1, cursor: one?.next_cursor ?? '' });
      expect(two?.items.map((item) => item.id)).toEqual([runIds.done]);
      expect(two?.has_more).toBe(false);
      expect((await call(editor, 'GET', '/jobs/no.such_job/runs')).status).toBe(404);
    });

    // The worker's poller suite takes every pending request in the table. These tests file theirs
    // under the shared lock it holds while it runs, and remove them before letting go.
    const withRequestsRemoved = (run: () => Promise<void>) =>
      withSharedTablesLock(async () => {
        try {
          await run();
        } finally {
          await withAdminTx(database, (tx) =>
            tx.execute(sql`DELETE FROM job_run_requests WHERE job_name IN (${jobOk}, ${jobNo})`),
          );
        }
      }, url);

    test(
      'run now: filed for the worker, once at a time, never for a job that forbids it',
      () =>
        withRequestsRemoved(async () => {
          const res = await call(editor, 'POST', `/jobs/${jobOk}/run`, { reason });
          expect(res.status).toBe(202);
          const request = await json(res);
          expect(request).toMatchObject({
            job_name: jobOk,
            kind: 'run',
            status: 'pending',
            requested_by: editor.adminId,
          });
          expect(await lastAudit(request.id as string)).toMatchObject({ action: 'job.run' });
          expect((await call(editor, 'POST', `/jobs/${jobOk}/run`, { reason })).status).toBe(409);
          const refused = await call(editor, 'POST', `/jobs/${jobNo}/run`, { reason });
          expect(refused.status).toBe(409);
          expect(JSON.stringify(await json(refused))).toContain('destructive');
          expect((await call(editor, 'POST', '/jobs/no.such_job/run', { reason })).status).toBe(
            404,
          );
          const listed = await json(await call(editor, 'GET', '/jobs?limit=100'));
          const job = (listed.items as Record<string, unknown>[]).find(
            (item) => item.name === jobOk,
          );
          expect((job?.pending_request as { id: string }).id).toBe(request.id as string);
        }),
      120_000,
    );

    test(
      'retry: only a failed run, once at a time',
      () =>
        withRequestsRemoved(async () => {
          const res = await call(editor, 'POST', `/jobs/runs/${runIds.failed}/retry`, { reason });
          expect(res.status).toBe(202);
          expect(await json(res)).toMatchObject({ kind: 'retry', source_job_id: runIds.failed });
          expect(
            (await call(editor, 'POST', `/jobs/runs/${runIds.failed}/retry`, { reason })).status,
          ).toBe(409);
          expect(
            (await call(editor, 'POST', `/jobs/runs/${runIds.done}/retry`, { reason })).status,
          ).toBe(409);
          expect(
            (await call(editor, 'POST', `/jobs/runs/${crypto.randomUUID()}/retry`, { reason }))
              .status,
          ).toBe(404);
          expect((await call(bare, 'POST', `/jobs/${jobOk}/run`, { reason })).status).toBe(403);
        }),
      120_000,
    );

    test('audit.verify_chain is never filed here: a run is 422 params_required, a retry 409 (TRX-181)', async () => {
      const verify = 'audit.verify_chain';
      const pending = async () =>
        (await database.db.execute(sql`
          SELECT count(*)::int AS n FROM job_run_requests
           WHERE job_name = ${verify} AND requested_by = ${editor.adminId}::uuid`)) as unknown as {
          n: number;
        }[];
      const run = await call(editor, 'POST', `/jobs/${verify}/run`, { reason });
      expect(run.status).toBe(422);
      expect(await json(run)).toMatchObject({ reason: 'validation', cause: 'params_required' });
      expect(
        JSON.stringify(await json(await call(editor, 'POST', `/jobs/${verify}/run`, { reason }))),
      ).toContain('POST /audit/chain-runs');
      // A retry would repeat another admin's range: refused before the queue is read.
      const retry = await createPlatformAdminRepository(database).requestRun(
        { actorKind: 'admin', adminId: editor.adminId, permissionKey: 'jobs.run', reason },
        { name: verify, kind: 'retry', sourceJobId: crypto.randomUUID() },
      );
      expect(retry).toMatchObject({ ok: false, code: 'illegal_state' });
      expect(await pending()).toEqual([{ n: 0 }]);
    });

    test('without a readable queue the catalogue still answers; runs are 503', async () => {
      // A login with no access to the pgboss schema (the worker's; P-0959).
      const blind = createPlatformAdminRepository(blindDatabase);
      const page = await blind.listJobs({ limit: 100 });
      const job = page.items.find((item) => item.name === jobOk);
      expect(job).toMatchObject({ runs_available: false, last_run: null });
      await expect(blind.jobRuns(jobOk, { limit: 10 })).rejects.toBeInstanceOf(
        QueueUnavailableError,
      );
      await expect(blind.getRun(runIds.failed)).rejects.toBeInstanceOf(QueueUnavailableError);
    });
  });

  describe('rule 5 in production mode', () => {
    const refused = async (statement: ReturnType<typeof sql>) => {
      try {
        await withAdminTx(production, (tx) => tx.execute(statement));
      } catch (error) {
        for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
          if ((e as { code?: string }).code === '42501') return true;
        }
        throw error;
      }
      return false;
    };

    test('the database refuses unapproved writes to rate limits, vendors and markets', async () => {
      expect(
        await refused(sql`UPDATE rate_limit_policies SET max_requests = 9 WHERE key = ${policy}`),
      ).toBe(true);
      expect(
        await refused(
          sql`UPDATE vendor_settings SET settings = '{"a":1}' WHERE vendor = ${vendor}`,
        ),
      ).toBe(true);
      expect(await refused(sql`UPDATE countries SET dial_code = '+998' WHERE iso2 = ${iso}`)).toBe(
        true,
      );
      expect(await refused(sql`UPDATE cities SET is_popular = true WHERE country = ${iso}`)).toBe(
        true,
      );
    });

    test('approved, a rate limit, a rotation and a new city go through the trigger', async () => {
      const registry = createApprovalRegistry();
      registerPlatformExecutors(registry);
      const engine = createApprovalEngine({ database: production, registry });
      const through = async (action: string, targetId: string | null, change: unknown) => {
        const asked = await engine.request(actor(editor), { action, targetId, change, reason });
        expect(asked).toMatchObject({ ok: true });
        if (!asked.ok) return '';
        expect(await engine.approve(actor(decider), asked.approvalId, null)).toMatchObject({
          ok: true,
        });
        return asked.approvalId;
      };
      await through('security.rate_limit.update', policy, { max_requests: 8 });
      await through('config.vendor.rotate', vendor, {});
      // GAP-MOD02-28: the trigger compares the approval's target with the new row's id.
      const created = await through('config.market.city.create', null, {
        country: iso,
        name: 'Prodville',
        ascii_name: `prodville_${letters}`,
        admin_area: null,
        latitude: 7,
        longitude: 3,
        timezone: 'Africa/Lagos',
        is_popular: false,
        market_status: 'waitlist',
        launch_note_key: null,
        display_order: null,
      });
      const [city] = await rows(
        database,
        sql`SELECT c.id::text AS id, a.target_id, a.status::text AS status
              FROM cities c JOIN admin_approvals a ON a.id = c.approval_id
             WHERE c.approval_id = ${created}::uuid`,
      );
      expect(city).toMatchObject({ status: 'executed' });
      expect(city?.target_id).toBe(city?.id);
      // Its audit row names the city too (TRX-178).
      const [audit] = await rows(
        database,
        sql`SELECT target_id FROM admin_audit_log
             WHERE approval_id = ${created}::uuid AND action = 'config.market.city.create'`,
      );
      expect(audit?.target_id).toBe(city?.id);
    });
  });

  test('without wiring, every platform route answers 503', async () => {
    expect((await call(editor, 'GET', '/jobs', undefined, {}, unwiredApp)).status).toBe(503);
  });
});
