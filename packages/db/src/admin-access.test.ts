import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { enqueueNotification } from './notification-outbox';
import * as schema from './schema';
import { adminPermissions, adminRoles, adminUsers, remoteConfig } from './schema';
import { databaseReady, withSharedTablesLock } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// MOD-01-DB-01: migration 0009 (GAP-MOD01-02, -03, -07) and the admin-access seed checked against
// [TR §7.3] and MOD-01 plan section 3.1, on a real PostgreSQL 16
// (`pnpm services:up && pnpm db:migrate && pnpm db:roles`). Every row written here is synthetic
// and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}

describe.skipIf(!ready)('admin access schema (migration 0009) and seed', () => {
  let admin: Database;
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await admin.close();
  });

  test('GAP-MOD01-02: the console rules are config keys with the decided values and ceilings', async () => {
    // API suites set some of these keys for a moment under the shared lock (approvals rule 47,
    // config rule 46); read under it, so the values are the seeded ones.
    const rows = await withSharedTablesLock(
      async () =>
        admin.db
          .select({
            key: remoteConfig.key,
            value: remoteConfig.value,
            min: remoteConfig.minValue,
            max: remoteConfig.maxValue,
            unit: remoteConfig.unit,
            group: remoteConfig.groupKey,
          })
          .from(remoteConfig)
          .where(sql`${remoteConfig.key} LIKE 'admin.%'`),
      url,
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    const expected: Record<string, unknown> = {
      'admin.password_min_length': 12,
      'admin.invite_valid_hours': 72,
      'admin.session_idle_minutes': 30,
      'admin.session_idle_warning_minutes': 5,
      'admin.reauth_window_minutes': 5,
      'admin.approval_expiry_hours': 72,
      'admin.allowed_email_domains': ['1minit.com'],
      'admin.security_alert_lock_hours': 24,
      'admin.super_admin_second_grant_max_days': 90,
      'admin.trusted_device_required_roles': [
        'super_admin',
        'finance',
        'trust_safety_lead',
        'privacy_officer',
      ],
      'admin.alerts.lookback_days': 90,
      'admin.alerts.offhours': { start: '00:00', end: '05:00', tz: 'Africa/Lagos' },
      // The sign-in alert thresholds of migration 0014 (MOD-01-API-09 (a), TRX-121).
      'admin.alerts.repeated_failures': { count: 5, window_minutes: 15 },
      'admin.alerts.spray': { emails: 3, window_minutes: 15 },
      'admin.alerts.prefix': { v4: 24, v6: 48 },
      'admin.alerts.travel_kmh': 900,
      'admin.audit_query_max_days': 31,
      'admin.export_link_valid_hours': 24,
      'admin.recovery_codes_low_water': 2,
      // Trusted-device enforcement, off until set (migration 0041, GAP-MOD01-59).
      'admin.trusted_device_enforcement': false,
      // The member-administration constants of migration 0055 (MOD-05-DB-01, GAP-MOD05-05).
      'admin.bulk_action_max': 50,
      'admin.pii_reveal_seconds': 300,
      // The Member 360 overview length of migration 0057 (MOD-05-API-03a, GAP-MOD05-11).
      'admin.member360_overview_items': 10,
      // The pending sign-in's life of migration 0287 (P-1003, GAP-MOD01-15 (g)): shorten only.
      'admin.pending_signin_seconds': 300,
      // The console search's length of migration 0290 (P-1008, GAP-MOD00-82): narrow only.
      'admin.search_query_min_chars': 2,
      'admin.search_query_max_chars': 100,
      // P-1043 (TRX-819): a console export link's own life, migration 0346.
      'admin.export_link_ttl_minutes': 60,
      // P-1348 (TRX-1123, GAP-MOD00-05): the console's display zone, migration 0360.
      'admin.display_timezone': 'Africa/Lagos',
    };
    expect(Object.keys(byKey).sort()).toEqual(Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) expect(byKey[key]?.value).toEqual(value);
    // The first three can be tightened but never loosened past the decided value.
    expect(Number(byKey['admin.session_idle_minutes']?.max)).toBe(30);
    expect(Number(byKey['admin.session_idle_warning_minutes']?.max)).toBe(5);
    expect(Number(byKey['admin.reauth_window_minutes']?.max)).toBe(5);
    expect(Number(byKey['admin.pending_signin_seconds']?.max)).toBe(300);
    // Every admin key is in the `admin` group (TRX-052 backfill), and the bounds keep the
    // "tighten only" direction: longer passwords, shorter-lived invites, longer alert locks.
    expect(rows.every((r) => r.group === 'admin')).toBe(true);
    const bounds = (key: string) => [
      Number(byKey[key]?.min),
      Number(byKey[key]?.max),
      byKey[key]?.unit,
    ];
    expect(bounds('admin.password_min_length')).toEqual([12, 128, 'characters']);
    expect(bounds('admin.invite_valid_hours')).toEqual([1, 72, 'hours']);
    expect(bounds('admin.security_alert_lock_hours')).toEqual([24, 168, 'hours']);
    expect(bounds('admin.alerts.travel_kmh')).toEqual([100, 2000, 'km/h']);
    expect(bounds('admin.bulk_action_max')).toEqual([1, 50, 'members']);
    expect(bounds('admin.pii_reveal_seconds')).toEqual([60, 1800, 'seconds']);
    expect(bounds('admin.member360_overview_items')).toEqual([1, 25, 'items']);
    expect(bounds('admin.search_query_min_chars')).toEqual([2, 20, 'characters']);
    expect(bounds('admin.search_query_max_chars')).toEqual([20, 100, 'characters']);
    expect(bounds('admin.export_link_ttl_minutes')).toEqual([5, 60, 'minutes']);
    const ints = rows.filter((r) => typeof r.value === 'number');
    for (const r of ints) {
      expect(Number(r.value)).toBeGreaterThanOrEqual(Number(r.min));
      expect(Number(r.value)).toBeLessThanOrEqual(Number(r.max));
    }
    // The wait for the lock can outlast the default 5 s while a worker suite holds it.
  }, 120_000);

  test('GAP-MOD01-03: a new admin has no password change due', async () => {
    const row = await rolledBack(async (tx) => {
      const [created] = await tx
        .insert(adminUsers)
        .values({
          email: 'synthetic.admin@1minit.com',
          fullName: 'Synthetic Admin',
          displayName: 'Synthetic',
        })
        .returning({
          due: adminUsers.passwordChangeRequired,
          mfa: adminUsers.mfaRequired,
          status: adminUsers.status,
        });
      return created;
    });
    expect(row).toEqual({ due: false, mfa: true, status: 'invited' });
  });

  test('GAP-MOD01-07: staff e-mail goes through the outbox with N37 and N38', async () => {
    const templates = await admin.sql<Record<string, unknown>[]>`
      SELECT code, channels::text, category_key, required_channels::text, bypass_quiet_hours,
             deep_link, email_template, is_active
      FROM notification_templates WHERE code IN ('N37', 'N38') ORDER BY code`;
    expect([...templates]).toEqual([
      {
        code: 'N37',
        channels: '{email}',
        category_key: 'security',
        required_channels: '{email}',
        bypass_quiet_hours: true,
        deep_link: '/invite/:token',
        email_template: 'admin_invite',
        is_active: true,
      },
      {
        code: 'N38',
        channels: '{email}',
        category_key: 'security',
        required_channels: '{email}',
        bypass_quiet_hours: true,
        deep_link: '/account/security',
        email_template: 'admin_security_alert',
        is_active: true,
      },
    ]);
    const kinds = await rolledBack(async (tx) => {
      const staff = (fill: number) =>
        ({
          kind: 'admin',
          channel: 'email',
          addressEncrypted: new Uint8Array([1, 2, 3]),
          addressHash: new Uint8Array(32).fill(fill),
        }) as const;
      const invite = await enqueueNotification(tx, {
        templateCode: 'N37',
        recipient: staff(7),
        locale: 'en',
      });
      const alert = await enqueueNotification(tx, {
        templateCode: 'N38',
        recipient: staff(8),
        locale: 'en',
      });
      const result = { ids: [...invite.ids, ...alert.ids] };
      return tx
        .select({
          recipient_kind: schema.notifications.recipientKind,
          channel: schema.notifications.channel,
        })
        .from(schema.notifications)
        .where(inArray(schema.notifications.id, result.ids));
    });
    expect(kinds).toEqual([
      { recipient_kind: 'admin', channel: 'email' },
      { recipient_kind: 'admin', channel: 'email' },
    ]);
  });

  test('GAP-MOD01-07: the database refuses staff mail off e-mail and unknown recipient kinds', async () => {
    const insert = (kind: string, channel: string) =>
      rolledBack((tx) =>
        tx.execute(sql`
          INSERT INTO notifications (template_code, channel, recipient_kind, recipient_enc, recipient_hash, locale)
          VALUES ('N37', ${channel}::notif_channel_t, ${kind}, '\\x01'::bytea, decode(repeat('07', 32), 'hex'), 'en')`),
      );
    /** The constraint that refused the insert (drizzle wraps the driver's error in `cause`). */
    const refusedBy = (query: Promise<unknown>) =>
      query.then(
        () => 'accepted',
        (error: unknown) =>
          (error as { cause?: { constraint_name?: string } }).cause?.constraint_name ??
          String(error),
      );
    expect(await refusedBy(insert('admin', 'sms'))).toBe('ck_notifications_admin_email');
    expect(await refusedBy(insert('robot', 'email'))).toBe('notifications_recipient_kind_check');
  });

  // The full role-permission matrix of [TR §7.3] (89 keys, and `audit.verify_chain` from migration
  // 0040, TRX-181) is checked here by count and, for the 12 keys MOD-01 owns, row by row; each later module's DB task checks the flags and holders of
  // its own keys (MOD-01 plan section 8, row 1).
  test('[TR §7.3] seed: ten system roles, super_admin capped at two holders, 92 permissions', async () => {
    const roles = await admin.db
      .select({
        key: adminRoles.key,
        isSystem: adminRoles.isSystem,
        maxHolders: adminRoles.maxHolders,
      })
      .from(adminRoles)
      // Other suites add roles of their own on the same database, never system ones. `key` is
      // UNIQUE, so no other role can hold one of these ten keys.
      .where(eq(adminRoles.isSystem, true));
    expect(roles.map((r) => r.key).sort()).toEqual([
      'admin',
      'analyst',
      'content_editor',
      'finance',
      'privacy_officer',
      'researcher',
      'reviewer',
      'super_admin',
      'support',
      'trust_safety_lead',
    ]);
    expect(roles.find((r) => r.key === 'super_admin')?.maxHolders).toBe(2);
    const [count] = await admin.db.select({ n: sql<number>`count(*)::int` }).from(adminPermissions);
    // 91: 0102 (P-0490, GAP-MOD09-45) adds age_checks.view_document.
    // 92: 0186 (P-0524) adds billing.reconcile.
    // 93: 0221 (P-0757) adds privacy.rectify.
    // 94: 0252 (P-0855) adds content.finance_signoff.
    // 95: 0254 (P-0875) adds billing.subscriptions.
    // 96: 0257 (P-0876) adds billing.payouts.import.
    // 97: 0260 (P-0859) adds applications.manage.
    expect(count?.n).toBe(97);
  });

  test('MOD-01 section 3.1: the admin-access permissions carry their flags and seeded holders', async () => {
    // key: [requires reason, approval, re-auth, seeded holders]
    const table: Record<string, [boolean, boolean, boolean, string[]]> = {
      'admins.read': [false, false, false, ['admin', 'super_admin']],
      'admins.manage': [true, true, true, ['super_admin']],
      'admins.sessions.revoke': [true, false, true, ['super_admin']],
      'admins.unlock': [true, false, true, ['admin', 'super_admin']],
      'roles.read': [false, false, false, ['admin', 'privacy_officer', 'super_admin']],
      'roles.manage': [true, true, true, ['super_admin']],
      'approvals.read': [false, false, false, ['admin', 'privacy_officer', 'super_admin']],
      'approvals.decide': [
        true,
        false,
        true,
        ['admin', 'finance', 'super_admin', 'trust_safety_lead'],
      ],
      'audit.read': [
        false,
        false,
        false,
        ['admin', 'privacy_officer', 'super_admin', 'trust_safety_lead'],
      ],
      'audit.export': [true, false, true, ['privacy_officer', 'super_admin']],
      // "Verify range now" (migration 0040, TRX-181): a read-only check, super admins only.
      'audit.verify_chain': [false, false, false, ['super_admin']],
      'security.break_glass': [true, true, true, ['super_admin']],
    };
    const keys = Object.keys(table);
    const flags = await admin.db
      .select({
        key: adminPermissions.key,
        reason: adminPermissions.requiresReason,
        approval: adminPermissions.requiresApproval,
        reauth: adminPermissions.requiresReauth,
      })
      .from(adminPermissions)
      .where(inArray(adminPermissions.key, keys));
    const holders = await admin.db
      .select({ key: schema.adminRolePermissions.permissionKey, role: adminRoles.key })
      .from(schema.adminRolePermissions)
      .innerJoin(adminRoles, eq(adminRoles.id, schema.adminRolePermissions.roleId))
      // Only the seeded system roles: other suites grant these keys to roles of their own.
      .where(
        and(
          inArray(schema.adminRolePermissions.permissionKey, keys),
          eq(adminRoles.isSystem, true),
        ),
      );
    expect(flags).toHaveLength(keys.length);
    for (const row of flags) {
      const entry = table[row.key];
      if (!entry) throw new Error(`unexpected permission ${row.key}`);
      const [reason, approval, reauth, roles] = entry;
      expect({
        key: row.key,
        reason: row.reason,
        approval: row.approval,
        reauth: row.reauth,
      }).toEqual({
        key: row.key,
        reason,
        approval,
        reauth,
      });
      const held = holders
        .filter((h) => h.key === row.key)
        .map((h) => h.role)
        .sort();
      expect({ key: row.key, held }).toEqual({ key: row.key, held: roles });
    }
  });

  test('every MOD-01 model reads its table', async () => {
    const models = [
      schema.adminUsers,
      schema.adminMfaFactors,
      schema.adminRecoveryCodes,
      schema.adminSessions,
      schema.adminLoginAttempts,
      schema.adminTrustedDevices,
      schema.adminSecurityAlerts,
      schema.adminPermissions,
      schema.adminRoles,
      schema.adminRolePermissions,
      schema.adminUserRoles,
      schema.adminApprovals,
      schema.adminAuditLog,
      schema.adminAuditChainRuns,
      schema.adminExports,
      schema.adminNotifications,
      schema.securityIncidents,
    ];
    for (const model of models) {
      const rows = await admin.db.select().from(model).limit(1);
      expect(Array.isArray(rows)).toBe(true);
    }
  });
});
