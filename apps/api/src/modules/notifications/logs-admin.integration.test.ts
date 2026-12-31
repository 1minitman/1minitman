import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createDeliveryLogs } from './index';

// MOD-11-API-06 on PostgreSQL: the A26 logs ([ADM A26], rule 20; GAP-MOD11-22 to -26, TRX-165).
// Every row this file writes is synthetic, scoped to this run (its own member, its own e-mail
// domain), and removed after; assertions read only those rows, so rows other suites leave behind
// change nothing.

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const HOUR = 3_600_000;

describe.skipIf(!url || !ownerUrl)('the A26 log API on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const domain = `sup-${run}.example.test`;
  const address = (local: string) => `${local}@${domain}`;
  const digits = String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
  const phone = `+23480${digits}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  let memberId = '';
  let otherMemberId = '';
  const rows: Record<string, string> = {};

  interface Who {
    adminId: string;
    cookie: string;
  }
  let reader: Who;
  let remover: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'delivery log test',
        })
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
          fullName: 'Synthetic Log Admin',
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
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, cookie };
  };

  const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    reader = await makeAdmin('reader', await role('reads', ['notifications.read']));
    remover = await makeAdmin(
      'remover',
      await role('removes', ['notifications.read', 'notifications.templates']),
    );
    bare = await makeAdmin('bare');
    await withAdminTx(database, async (tx) => {
      const users = (await tx.execute(sql`
        INSERT INTO users (email) VALUES (${`member.${run}@example.test`}),
                                         (${`other.${run}@example.test`})
        RETURNING id`)) as unknown as { id: string }[];
      memberId = users[0]?.id ?? '';
      otherMemberId = users[1]?.id ?? '';
      const insert = async (name: string, values: SqlValues) => {
        const [row] = (await tx.execute(sql`
          INSERT INTO notifications (user_id, template_code, channel, locale, params, status,
                                     provider, attempts, error, created_at, scheduled_for)
          VALUES (${values.user}::uuid, ${values.template}, ${values.channel}::notif_channel_t,
                  'en', ${JSON.stringify(values.params)}::jsonb,
                  ${values.status}::delivery_status_t, ${values.provider}, 1, ${values.error},
                  ${values.at}::timestamptz, ${values.at}::timestamptz)
          RETURNING id`)) as unknown as { id: string }[];
        rows[name] = row?.id ?? '';
      };
      type SqlValues = {
        user: string;
        template: string;
        channel: string;
        params: unknown;
        status: string;
        provider: string | null;
        error: string | null;
        at: string;
      };
      const base = {
        user: memberId,
        template: 'N11',
        channel: 'email',
        params: { code: 'SECRET-PARAM-VALUE', name: 'Ada' },
        status: 'sent',
        provider: 'resend',
        error: null,
        at: ago(2),
      };
      await insert('recent', base);
      await insert('older', { ...base, at: ago(5) });
      await insert('sms', { ...base, channel: 'sms', provider: 'termii', at: ago(3) });
      await insert('failed', {
        ...base,
        status: 'failed',
        error: 'resend:rejected',
        template: 'N18',
        at: ago(4),
      });
      await insert('yesterday', { ...base, at: ago(30) });
      await insert('ancient', { ...base, at: ago(24 * 100) });
      await insert('notObject', { ...base, params: ['x'], at: ago(1) });
      await insert('other', { ...base, user: otherMemberId, at: ago(2) });
      const [contact] = (await tx.execute(sql`
        INSERT INTO trusted_contacts (user_id, name, phone, channel)
        VALUES (${memberId}::uuid, 'Synthetic Contact', ${phone}, 'sms')
        RETURNING id`)) as unknown as { id: string }[];
      const message = async (name: string, kind: string, direction: string, at: string) => {
        const [row] = (await tx.execute(sql`
          INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel,
                                                status, provider, created_at)
          VALUES (${contact?.id ?? ''}::uuid, ${direction}, ${kind}, 'sms', 'sent', 'termii',
                  ${at}::timestamptz)
          RETURNING id`)) as unknown as { id: string }[];
        rows[name] = row?.id ?? '';
      };
      await message('optIn', 'opt_in_request', 'outbound', ago(2));
      await message('yes', 'reply_yes', 'inbound', ago(1));
      await message('oldMessage', 'date_shared', 'outbound', ago(48));
    });
    // The admin API adds no suppression (no manual-add endpoint, GAP-MOD11-24; its login holds no
    // INSERT since 0363, P-1359): the rows are seeded as the migration role.
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO email_suppressions (email, reason, created_at)
      VALUES (${address('bounced')}, 'hard_bounce', now() - interval '3 minutes'),
             (${address('complained')}, 'complaint', now() - interval '2 minutes'),
             (${address('unsubscribed')}, 'unsubscribe_marketing', now() - interval '1 minute')`;
    await owner.end();
    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    app = createApp({
      ...base,
      surfaces: { ...surfaces, notificationLogs: createDeliveryLogs({ database }) },
    });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(sql`DELETE FROM email_suppressions WHERE email LIKE ${`%@${domain}`}`);
          // Notifications and trusted contacts go with the members (ON DELETE CASCADE / by id).
          await tx.execute(
            sql`DELETE FROM notifications WHERE user_id IN (${memberId}::uuid, ${otherMemberId}::uuid)`,
          );
          await tx.execute(
            sql`DELETE FROM users WHERE id IN (${memberId}::uuid, ${otherMemberId}::uuid)`,
          );
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      url,
    );
    await database.close();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, target = app) =>
    target.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  type Page = { items: Record<string, unknown>[]; next_cursor: string | null; has_more: boolean };
  const page = async (who: Who, path: string) => {
    const res = await call(who, 'GET', path);
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  };
  const ids = (body: Page) => body.items.map((item) => item.id);
  const logs = (query: string) => page(reader, `/notifications/logs?user_id=${memberId}&${query}`);
  const fieldOf = async (res: Response) =>
    ((await res.json()) as { errors?: { path: string }[] }).errors?.[0]?.path;
  const reason = 'the member asked for mail again';

  describe('GET /notifications/logs (rule 20, GAP-MOD11-22)', () => {
    test('needs notifications.read; unwired, 503', async () => {
      expect((await call(bare, 'GET', '/notifications/logs')).status).toBe(403);
      expect((await call(reader, 'GET', '/notifications/logs', undefined, unwiredApp)).status).toBe(
        503,
      );
    });

    test('the last 24 hours by default, newest first, each column of A26', async () => {
      const body = await logs('limit=25');
      expect(ids(body)).toEqual([rows.notObject, rows.recent, rows.sms, rows.failed, rows.older]);
      const failed = body.items.find((item) => item.id === rows.failed)!;
      expect(Object.keys(failed).sort()).toEqual(
        [
          'attempts',
          'broadcast_id',
          'channel',
          'created_at',
          'error',
          'id',
          'locale',
          'param_keys',
          'provider',
          'recipient_kind',
          'scheduled_for',
          'sent_at',
          'status',
          'template_code',
          'user_id',
        ].sort(),
      );
      expect(failed).toMatchObject({
        user_id: memberId,
        recipient_kind: 'member',
        template_code: 'N18',
        channel: 'email',
        locale: 'en',
        status: 'failed',
        provider: 'resend',
        attempts: 1,
        error: 'resend:rejected',
      });
    });

    test('parameters by name only: no value leaves', async () => {
      const res = await call(reader, 'GET', `/notifications/logs?user_id=${memberId}`);
      const text = await res.text();
      expect(text).not.toContain('SECRET-PARAM-VALUE');
      expect(text).not.toContain('Ada');
      const body = JSON.parse(text) as Page;
      expect(body.items.find((item) => item.id === rows.recent)!.param_keys).toEqual([
        'code',
        'name',
      ]);
      // A parameter value that is not an object has no names.
      expect(body.items.find((item) => item.id === rows.notObject)!.param_keys).toEqual([]);
    });

    test('rule 20: a window: from inclusive, to exclusive, at most 90 days back', async () => {
      const wider = await logs(`from=${encodeURIComponent(ago(24 * 89))}&limit=100`);
      expect(ids(wider)).toContain(rows.yesterday);
      expect(ids(wider)).not.toContain(rows.ancient);
      const narrow = await logs(
        `from=${encodeURIComponent(ago(4.5))}&to=${encodeURIComponent(ago(2.5))}`,
      );
      expect(ids(narrow)).toEqual([rows.sms, rows.failed]);
      const tooOld = await call(
        reader,
        'GET',
        `/notifications/logs?from=${encodeURIComponent(ago(24 * 91))}`,
      );
      expect(tooOld.status).toBe(422);
      expect(await fieldOf(tooOld)).toBe('from');
      const backwards = await call(
        reader,
        'GET',
        `/notifications/logs?from=${encodeURIComponent(ago(1))}&to=${encodeURIComponent(ago(2))}`,
      );
      expect(backwards.status).toBe(422);
    });

    test('filters: template, channel, status, provider, member; sorts either way', async () => {
      expect(ids(await logs('template_code=N18'))).toEqual([rows.failed]);
      expect(ids(await logs('channel=sms'))).toEqual([rows.sms]);
      expect(ids(await logs('status=failed'))).toEqual([rows.failed]);
      expect(ids(await logs('provider=termii'))).toEqual([rows.sms]);
      expect(ids(await page(reader, `/notifications/logs?user_id=${otherMemberId}`))).toEqual([
        rows.other,
      ]);
      expect(ids(await logs('sort=created_at:asc'))).toEqual([
        rows.older,
        rows.failed,
        rows.sms,
        rows.recent,
        rows.notObject,
      ]);
      expect((await call(reader, 'GET', '/notifications/logs?channel=fax')).status).toBe(422);
    });

    test('pages by keyset', async () => {
      const first = await logs('limit=25');
      expect(first.has_more).toBe(false);
      expect(first.next_cursor).toBeNull();
    });
  });

  describe('e-mail suppressions (GAP-MOD11-23, -24, -26)', () => {
    const mine = (body: Page) =>
      body.items.filter((item) => String(item.email_masked).endsWith(`@${domain}`));

    test('the list shows addresses masked, never an id, a hash or the address', async () => {
      const res = await call(reader, 'GET', '/email-suppressions?limit=100');
      expect(res.status).toBe(200);
      const text = await res.text();
      for (const local of ['bounced', 'complained', 'unsubscribed']) {
        expect(text).not.toContain(address(local));
      }
      const body = JSON.parse(text) as Page;
      const own = mine(body);
      expect(own).toEqual([
        {
          email_masked: `u***@${domain}`,
          reason: 'unsubscribe_marketing',
          created_at: expect.any(String),
        },
        { email_masked: `c***@${domain}`, reason: 'complaint', created_at: expect.any(String) },
        { email_masked: `b***@${domain}`, reason: 'hard_bounce', created_at: expect.any(String) },
      ]);
      const hidden = (await database.db.execute(
        sql`SELECT id::text AS id FROM email_suppressions WHERE email LIKE ${`%@${domain}`}`,
      )) as unknown as { id: string }[];
      for (const { id } of hidden) expect(text).not.toContain(id);
      const filtered = mine(await page(reader, '/email-suppressions?reason=complaint&limit=100'));
      expect(filtered.map((item) => item.reason)).toEqual(['complaint']);
      expect((await call(bare, 'GET', '/email-suppressions')).status).toBe(403);
    });

    test('search is exact, in the body, case-insensitive; 404 when not suppressed', async () => {
      const found = await call(reader, 'POST', '/email-suppressions/search', {
        email: ` Bounced@${domain.toUpperCase()} `,
      });
      expect(found.status).toBe(200);
      expect(await found.json()).toEqual({
        email_masked: `b***@${domain}`,
        reason: 'hard_bounce',
        created_at: expect.any(String),
      });
      const missing = await call(reader, 'POST', '/email-suppressions/search', {
        email: address('nobody'),
      });
      expect(missing.status).toBe(404);
      const extra = await call(reader, 'POST', '/email-suppressions/search', {
        email: address('bounced'),
        id: 'x',
      });
      expect(extra.status).toBe(422);
    });

    test('remove needs notifications.templates and a reason', async () => {
      const asReader = await call(reader, 'POST', '/email-suppressions/remove', {
        email: address('bounced'),
        reason,
      });
      expect(asReader.status).toBe(403);
      const noReason = await call(remover, 'POST', '/email-suppressions/remove', {
        email: address('bounced'),
      });
      expect(noReason.status).toBe(422);
    });

    test("unsubscribe_marketing is the member's choice: 409; unknown: 404", async () => {
      const refused = await call(remover, 'POST', '/email-suppressions/remove', {
        email: address('unsubscribed'),
        reason,
      });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { reason: string }).reason).toBe('illegal_state');
      const missing = await call(remover, 'POST', '/email-suppressions/remove', {
        email: address('nobody'),
        reason,
      });
      expect(missing.status).toBe(404);
      const still = (await database.db.execute(
        sql`SELECT count(*)::int AS n FROM email_suppressions WHERE email = ${address('unsubscribed')}`,
      )) as unknown as { n: number }[];
      expect(still[0]?.n).toBe(1);
      // Neither refusal is audited.
      const audited = await database.db
        .select({ id: adminAuditLog.id })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, remover.adminId),
            eq(adminAuditLog.action, 'email_suppression.remove'),
          ),
        );
      expect(audited).toHaveLength(0);
    });

    test('a removal deletes the row and is audited with only the masked address', async () => {
      const res = await call(remover, 'POST', '/email-suppressions/remove', {
        email: address('complained'),
        reason,
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(address('complained'));
      expect(JSON.parse(text)).toEqual({
        email_masked: `c***@${domain}`,
        reason: 'complaint',
        created_at: expect.any(String),
      });
      const left = (await database.db.execute(
        sql`SELECT count(*)::int AS n FROM email_suppressions WHERE email = ${address('complained')}`,
      )) as unknown as { n: number }[];
      expect(left[0]?.n).toBe(0);
      const [entry] = await database.db
        .select({
          action: adminAuditLog.action,
          targetType: adminAuditLog.targetType,
          targetId: adminAuditLog.targetId,
          reason: adminAuditLog.reason,
          before: adminAuditLog.before,
          after: adminAuditLog.after,
        })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, remover.adminId),
            eq(adminAuditLog.action, 'email_suppression.remove'),
          ),
        )
        .orderBy(desc(adminAuditLog.chainSeq))
        .limit(1);
      expect(entry).toMatchObject({
        action: 'email_suppression.remove',
        targetType: 'email_suppressions',
        targetId: null,
        reason,
        before: { email_masked: `c***@${domain}`, reason: 'complaint' },
      });
      expect(JSON.stringify(entry)).not.toContain(address('complained'));
      const searched = await call(reader, 'POST', '/email-suppressions/search', {
        email: address('complained'),
      });
      expect(searched.status).toBe(404);
    });
  });

  describe('GET /notifications/trusted-contact-messages (GAP-MOD11-25)', () => {
    const messages = (query = '') =>
      page(reader, `/notifications/trusted-contact-messages?user_id=${memberId}&${query}`);

    test('the contact masked with its dial code, no number, no body; 24 h by default', async () => {
      const res = await call(
        reader,
        'GET',
        `/notifications/trusted-contact-messages?user_id=${memberId}`,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(phone);
      expect(text).not.toContain(digits);
      const body = JSON.parse(text) as Page;
      expect(ids(body)).toEqual([rows.yes, rows.optIn]);
      expect(body.items[0]).toEqual({
        id: rows.yes,
        created_at: expect.any(String),
        user_id: memberId,
        contact_masked: `+234***${digits.slice(-2)}`,
        kind: 'reply_yes',
        direction: 'inbound',
        channel: 'sms',
        status: 'sent',
        provider: 'termii',
      });
    });

    test('filters and the window', async () => {
      expect(ids(await messages('kind=opt_in_request'))).toEqual([rows.optIn]);
      expect(ids(await messages('direction=inbound'))).toEqual([rows.yes]);
      expect(ids(await messages('status=failed'))).toEqual([]);
      expect(ids(await messages('sort=created_at:asc'))).toEqual([rows.optIn, rows.yes]);
      expect(ids(await messages(`from=${encodeURIComponent(ago(72))}`))).toEqual([
        rows.yes,
        rows.optIn,
        rows.oldMessage,
      ]);
      expect(
        ids(await page(reader, `/notifications/trusted-contact-messages?user_id=${otherMemberId}`)),
      ).toEqual([]);
      expect((await call(bare, 'GET', '/notifications/trusted-contact-messages')).status).toBe(403);
    });
  });
});
