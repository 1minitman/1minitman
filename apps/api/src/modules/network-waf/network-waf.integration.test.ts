import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AdminNetworkWaf } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createIpRuleReads } from '../network-rules';
import { createWafReads, createWafStore, placeholderWafReader, type WafReads } from './index';
import { fakeWafReader, memoryWafStatusCache, type FakeWafReader } from './waf-fake.test-support';

// MOD-17-API-06 on PostgreSQL (P-1120, TRX-894): GET /admin/v1/network/waf through the app on the
// admin login, with a recording Cloudflare reader and an in-memory status store (Redis
// `edge:waf:status` in production). MOD-17 rules 1, 16 and 18, each named in a test title. The
// rules use networks of the IPv6 documentation range with a per-run group; every admin, role, rule
// and event made here is removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const MINUTE = 60_000;

describe.skipIf(!ready)('the WAF page on PostgreSQL (MOD-17-API-06)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const group = (0x1000 + Math.floor(Math.random() * 0xe000)).toString(16);
  let subnet = 0;
  const net = () => `2001:db8:${group}:${(subnet += 1).toString(16)}::/64`;
  const eventRule = `p1120-${letters}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const rules: string[] = [];
  /** The page's reads, swapped per test. */
  let waf: WafReads;
  let reader: Cookie;
  let outsider: Cookie;
  type Cookie = string;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'WAF page test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId: string): Promise<Cookie> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `waf.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Network Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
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
    admins.push(adminId);
    return (
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? ''
    );
  };

  const page = async (cookie: Cookie = reader) => {
    const res = await app.request('/admin/v1/network/waf', {
      headers: { cookie, 'cf-connecting-ip': '203.0.113.9' },
    });
    return { status: res.status, body: (await res.json()) as AdminNetworkWaf };
  };

  /** A rule row as approvals and the sync job leave it. */
  const rule = async (row: {
    list?: 'allow' | 'deny';
    scope?: string;
    cf?: string | null;
    synced?: boolean;
    error?: string | null;
    removed?: boolean;
  }) => {
    const [made] = (await database.db.execute(sql`
      INSERT INTO ip_access_rules (cidr, list, scope, reason, expires_at, removed_at, cf_rule_id,
                                   synced_at, sync_error)
      VALUES (${net()}::cidr, ${row.list ?? 'deny'}::list_kind_t, ${row.scope ?? 'all'},
              'Synthetic range for the WAF test', now() + interval '7 days',
              ${row.removed ? sql`now()` : null}, ${row.cf ?? null},
              ${row.synced ? sql`now()` : null}, ${row.error ?? null})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    rules.push(made!.id);
    return made!.id;
  };

  const reads = (readerPort: FakeWafReader, cache = memoryWafStatusCache()) =>
    createWafReads({ store: createWafStore(database), cache, reader: readerPort, timeoutMs: 500 });

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('reader', await role('wafread', ['network.read']));
    outsider = await makeAdmin('outsider', await role('wafnone', ['jobs.read']));
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        networkIpRules: createIpRuleReads(database),
        networkWaf: { status: () => waf.status() },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      if (rules.length > 0) {
        await tx.execute(
          sql`DELETE FROM ip_access_rules WHERE id = ANY(${`{${rules.join(',')}}`}::uuid[])`,
        );
      }
      await tx.execute(sql`DELETE FROM edge_security_events WHERE rule_id = ${eventRule}`);
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  test('rule 18: Cloudflare unreachable: 200 with the last known status and its time', async () => {
    const fake = fakeWafReader();
    const fetchedAt = new Date(Date.now() - 5 * MINUTE).toISOString();
    waf = reads(fake, memoryWafStatusCache({ fetched_at: fetchedAt, snapshot: fake.snapshot }));
    fake.unreachable = true;
    const { status, body } = await page();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: 'last_known',
      checked_at: fetchedAt,
      zone: { plan: 'free' },
      rules: fake.snapshot.rules,
      usage: fake.snapshot.usage,
    });
    expect(fake.calls).toEqual(['wafStatus']);
    // Once it answers again, the page is live and the stored status renewed.
    fake.unreachable = false;
    const live = (await page()).body;
    expect(live.status).toBe('live');
    expect(new Date(live.checked_at!).getTime()).toBeGreaterThan(new Date(fetchedAt).getTime());
  });

  test('rule 18: drift entries are listed as a warning whether or not Cloudflare answers; API-only rules are not drift', async () => {
    const pending = await rule({});
    const failed = await rule({ error: 'rate_limited' });
    const leaving = await rule({ removed: true, cf: 'cf-gone' });
    const inSync = await rule({ cf: 'cf-held', synced: true });
    const scoped = await rule({ scope: 'api' });
    // An allow rule on `all` is never pushed (deny only). Removed here: a live one would turn on
    // MOD-01's admin allow-list for every suite on the database.
    const allow = await rule({ list: 'allow', scope: 'all', removed: true });
    await database.db.execute(sql`
      INSERT INTO edge_security_events (occurred_at, rule_id, rule_name, action)
      VALUES (now() - interval '1 hour', ${eventRule}, 'p1120 rule', 'block'),
             (now() - interval '2 hours', ${eventRule}, 'p1120 rule', 'block'),
             (now() - interval '3 hours', ${eventRule}, 'p1120 rule', 'managed_challenge'),
             (now() - interval '4 hours', ${eventRule}, 'p1120 rule', 'log'),
             (now() - interval '30 hours', ${eventRule}, 'p1120 rule', 'block')`);
    const fake = fakeWafReader();
    waf = reads(fake);
    const kinds = (body: AdminNetworkWaf) =>
      Object.fromEntries(
        body.sync.entries
          .filter((e) => rules.includes(e.rule_id))
          .map((e): [string, string] => [e.rule_id, e.kind]),
      );
    const expected: Record<string, string> = {
      [pending]: 'pending',
      [failed]: 'error',
      [leaving]: 'removal_pending',
    };
    for (const unreachable of [false, true]) {
      fake.unreachable = unreachable;
      waf = reads(fake);
      const { status, body } = await page();
      expect(status).toBe(200);
      expect(body.status).toBe(unreachable ? 'unknown' : 'live');
      expect(body.sync.state).toBe('drift');
      expect(body.sync.drift_count).toBeGreaterThanOrEqual(3);
      expect(body.sync.api_only_count).toBeGreaterThanOrEqual(1);
      expect(kinds(body)).toEqual(expected);
      expect(body.events_24h.find((e) => e.rule_id === eventRule)).toEqual({
        rule_id: eventRule,
        rule_name: 'p1120 rule',
        blocked: 2,
        challenged: 1,
        logged: 1,
      });
    }
    // The IP lists show the same, per rule.
    const listed = await app.request('/admin/v1/network/ip-rules?limit=100', {
      headers: { cookie: reader, 'cf-connecting-ip': '203.0.113.9' },
    });
    const states = Object.fromEntries(
      ((await listed.json()) as { items: { id: string; sync_state: string }[] }).items
        .filter((r) => rules.includes(r.id))
        .map((r) => [r.id, r.sync_state]),
    );
    expect(states).toMatchObject({
      [pending]: 'pending',
      [failed]: 'error',
      [leaving]: 'pending',
      [inSync]: 'in_sync',
      [scoped]: 'api_only',
      [allow]: 'api_only',
    });
  });

  test('rule 18: nothing known yet is unknown, not an error', async () => {
    const fake = fakeWafReader();
    fake.unreachable = true;
    waf = reads(fake);
    const { status, body } = await page();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: 'unknown',
      checked_at: null,
      zone: null,
      rules: [],
      usage: [],
    });
    // The placeholder in production answers the same way: not configured is unknown.
    waf = createWafReads({
      store: createWafStore(database),
      cache: memoryWafStatusCache(),
      reader: placeholderWafReader('production'),
    });
    expect((await page()).body).toMatchObject({ status: 'unknown', zone: null });
  });

  test('rule 16: reading the WAF page makes no change at Cloudflare', async () => {
    const fake = fakeWafReader();
    waf = reads(fake);
    expect((await page()).body.status).toBe('live');
    expect((await page()).body.status).toBe('live');
    // One read in the minute, and only the read: the port has no other method.
    expect(fake.calls).toEqual(['wafStatus']);
    expect(Object.keys(placeholderWafReader('local'))).toEqual(['wafStatus']);
  });

  test('rule 1: the WAF page needs network.read', async () => {
    waf = reads(fakeWafReader());
    expect((await page(outsider)).status).toBe(403);
    expect((await page(reader)).status).toBe(200);
    expect((await app.request('/admin/v1/network/waf')).status).toBe(401);
  });
});
