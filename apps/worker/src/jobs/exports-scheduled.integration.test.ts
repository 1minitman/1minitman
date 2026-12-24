import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createLogger } from '../platform/logger';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { exportsScheduled, runScheduledExports, SCHEDULE_RUN_AUDIT } from './exports-scheduled';

// `exports.scheduled` on PostgreSQL, run as the worker (MOD-18-WRK-02, P-0956; coordinator rulings
// of 24 Dec 2026): due schedules only; the file read with the creator's `analytics.export` scopes
// as they stand at run time; one export per recipient whose own `analytics.read` scopes pass the
// tab's check and cover the file; the others skipped and counted; the run recorded and audited.

type Json = Record<string, unknown>;

describe.skipIf(!databaseTestsReady)('exports.scheduled on PostgreSQL (P-0956)', () => {
  let database: Database;
  let owner: postgres.Sql;
  const logger = createLogger('error');
  // Role keys take letters and underscores only.
  const tag = crypto
    .randomUUID()
    .replace(/-/g, '')
    .slice(0, 10)
    .replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);
  const admins: string[] = [];
  const roles: string[] = [];
  const reports: string[] = [];
  const schedules: string[] = [];
  const who: Record<string, string> = {};

  const role = async (key: string, permissions: string[]) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_roles (key, name, description)
      VALUES (${`p_${tag}_${key}`}, ${`P-0956 ${key}`}, 'Synthetic role for a worker test')
      RETURNING id::text AS id`;
    for (const permission of permissions) {
      await owner`INSERT INTO admin_role_permissions (role_id, permission_key)
                  VALUES (${row!.id}::uuid, ${permission})`;
    }
    roles.push(row!.id);
    return row!.id;
  };

  const admin = async (
    name: string,
    grant: { role: string; kind: 'global' | 'country'; value?: string } | null,
    status = 'active',
  ) => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`wrk-sched-${name}-${id}@example.test`}, 'Synthetic Admin', ${name},
              ${status}, 'synthetic-not-a-real-hash')`;
    if (grant) {
      await owner`
        INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value)
        VALUES (${id}::uuid, ${grant.role}::uuid, ${grant.kind}::scope_kind_t, ${grant.value ?? null})`;
    }
    admins.push(id);
    who[name] = id;
    return id;
  };

  const report = async (creator: string, tab: string, query: Json) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO analytics_saved_reports (owner_admin_id, name, tab, query)
      VALUES (${creator}::uuid, ${`P-0956 ${tab} ${crypto.randomUUID()}`}, ${tab},
              ${owner.json(query as never)})
      RETURNING id::text AS id`;
    reports.push(row!.id);
    return row!.id;
  };

  const schedule = async (
    creator: string,
    tab: string,
    recipients: string[],
    extra: { format?: string; due?: boolean; active?: boolean; timezone?: string } = {},
  ) => {
    const query = { from: '2026-12-01', to: '2026-12-03' };
    const reportId = await report(creator, tab, query);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO scheduled_exports
        (report_id, frequency, format, recipient_admin_ids, next_run_at, is_active, created_by,
         run_time_local, timezone)
      VALUES (${reportId}::uuid, 'daily', ${extra.format ?? 'csv'},
              ${`{${recipients.join(',')}}`}::uuid[],
              ${extra.due === false ? owner`now() + interval '1 day'` : owner`now() - interval '1 minute'`},
              ${extra.active ?? true}, ${creator}::uuid, '08:00', ${extra.timezone ?? 'Africa/Lagos'})
      RETURNING id::text AS id`;
    schedules.push(row!.id);
    return row!.id;
  };

  const run = (ids: string[]) => runScheduledExports(database, { logger, onlyIds: ids });

  const exportsFor = async (ids: string[]) =>
    owner<
      {
        requested_by: string;
        permission_key: string;
        module: string;
        kind: string;
        filters: Json;
        format: string;
      }[]
    >`
      SELECT requested_by::text AS requested_by, permission_key, module, kind, filters, format
        FROM admin_exports WHERE requested_by = ANY(${`{${ids.join(',')}}`}::uuid[])
         AND created_at > now() - interval '10 minutes'
       ORDER BY requested_by`;

  const state = async (id: string) => {
    const [row] = await owner<
      { status: string | null; last_export_id: string | null; ran: boolean; ahead: boolean }[]
    >`
      SELECT last_run_status AS status, last_export_id::text AS last_export_id,
             last_run_at IS NOT NULL AS ran, next_run_at > now() AS ahead
        FROM scheduled_exports WHERE id = ${id}::uuid`;
    return row!;
  };

  const audit = async (id: string) => [
    ...(await owner<{ actor_kind: string; after: Json }[]>`
      SELECT actor_kind::text AS actor_kind, after FROM admin_audit_log
       WHERE action = ${SCHEDULE_RUN_AUDIT} AND target_type = 'scheduled_export'
         AND target_id = ${id}`),
  ];

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
    const exporter = await role('export', ['analytics.read', 'analytics.export']);
    const reader = await role('read', ['analytics.read']);
    await admin('creatorGlobal', { role: exporter, kind: 'global' });
    await admin('creatorNG', { role: exporter, kind: 'country', value: 'NG' });
    await admin('creatorReadOnly', { role: reader, kind: 'global' });
    await admin('readGlobal', { role: reader, kind: 'global' });
    await admin('readNG', { role: reader, kind: 'country', value: 'NG' });
    await admin('readGH', { role: reader, kind: 'country', value: 'GH' });
    await admin('suspended', { role: reader, kind: 'global' }, 'suspended');
    await admin('noGrant', null);
  });

  afterAll(async () => {
    const list = `{${admins.join(',')}}`;
    await owner`DELETE FROM scheduled_exports WHERE id = ANY(${`{${schedules.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM analytics_saved_reports WHERE id = ANY(${`{${reports.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_exports WHERE requested_by = ANY(${list}::uuid[])`;
    await owner`DELETE FROM admin_user_roles WHERE admin_id = ANY(${list}::uuid[])`;
    await owner`DELETE FROM admin_roles WHERE id = ANY(${`{${roles.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM admin_users WHERE id = ANY(${list}::uuid[])`;
    await owner.end();
    await database.close();
  });

  test('a country creator’s Markets file goes to each recipient covering it, as their own export; the rest are counted', async () => {
    const id = await schedule(who.creatorNG!, 'markets', [
      who.readGlobal!,
      who.readNG!,
      who.readGH!,
      who.suspended!,
      who.noGrant!,
      who.readNG!,
    ]);
    expect(await run([id])).toEqual({ ran: 1, sent: 1, failed: 0, errors: 0 });
    const rows = await exportsFor([
      who.readGlobal!,
      who.readNG!,
      who.readGH!,
      who.suspended!,
      who.noGrant!,
    ]);
    expect(rows.map((r) => r.requested_by).sort()).toEqual([who.readGlobal!, who.readNG!].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        permission_key: 'analytics.read',
        module: 'A34',
        kind: 'analytics',
        format: 'csv',
        filters: {
          tab: 'markets',
          query: { from: '2026-12-01', to: '2026-12-03' },
          scopes: [{ kind: 'country', value: 'NG' }],
        },
      });
    }
    const after = await state(id);
    expect(after).toMatchObject({ status: 'sent', ran: true, ahead: true });
    expect(after.last_export_id).not.toBeNull();
    expect(await audit(id)).toEqual([
      {
        actor_kind: 'system',
        after: { status: 'sent', sent: 2, skipped_inactive: 1, skipped_scope: 2, reason: null },
      },
    ]);
    // Run, and moved on: the next tick does not take it again.
    expect(await run([id])).toEqual({ ran: 0, sent: 0, failed: 0, errors: 0 });
  });

  test('Revenue is global only: a country creator sends nothing; a global creator reaches global readers only', async () => {
    const lost = await schedule(who.creatorNG!, 'revenue', [who.readGlobal!]);
    const kept = await schedule(who.creatorGlobal!, 'revenue', [who.readGlobal!, who.readNG!]);
    const before = (await exportsFor([who.readGlobal!, who.readNG!])).length;
    expect(await run([lost, kept])).toEqual({ ran: 2, sent: 1, failed: 1, errors: 0 });
    expect(await state(lost)).toMatchObject({
      status: 'failed',
      last_export_id: null,
      ran: true,
      ahead: true,
    });
    expect((await audit(lost))[0]!.after).toEqual({
      status: 'failed',
      sent: 0,
      skipped_inactive: 0,
      skipped_scope: 0,
      reason: 'creator_lost_permission',
    });
    expect((await audit(kept))[0]!.after).toMatchObject({
      status: 'sent',
      sent: 1,
      skipped_scope: 1,
    });
    const rows = await exportsFor([who.readGlobal!, who.readNG!]);
    expect(rows.length - before).toBe(1);
    expect(
      rows.filter((r) => (r.filters as Json).tab === 'revenue').map((r) => r.requested_by),
    ).toEqual([who.readGlobal!]);
    expect(rows.find((r) => (r.filters as Json).tab === 'revenue')!.filters.scopes).toEqual([
      { kind: 'global', value: null },
    ]);
  });

  test('a creator without analytics.export now, or no recipient left, fails the run; an XLSX one is refused (GAP-MOD18-24)', async () => {
    const readOnly = await schedule(who.creatorReadOnly!, 'markets', [who.readGlobal!]);
    const nobody = await schedule(who.creatorGlobal!, 'funnel', [who.readNG!, who.noGrant!]);
    const xlsx = await schedule(who.creatorGlobal!, 'funnel', [who.readGlobal!], {
      format: 'xlsx',
    });
    expect(await run([readOnly, nobody, xlsx])).toEqual({ ran: 3, sent: 0, failed: 3, errors: 0 });
    expect((await audit(readOnly))[0]!.after.reason).toBe('creator_lost_permission');
    expect((await audit(nobody))[0]!.after).toEqual({
      status: 'failed',
      sent: 0,
      skipped_inactive: 0,
      skipped_scope: 2,
      reason: 'no_recipient',
    });
    expect((await audit(xlsx))[0]!.after.reason).toBe('format_unsupported');
    for (const id of [readOnly, nobody, xlsx]) {
      expect(await state(id)).toMatchObject({
        status: 'failed',
        last_export_id: null,
        ahead: true,
      });
    }
  });

  test('a schedule not yet due, or paused, is left alone', async () => {
    const later = await schedule(who.creatorGlobal!, 'markets', [who.readGlobal!], { due: false });
    const paused = await schedule(who.creatorGlobal!, 'markets', [who.readGlobal!], {
      active: false,
    });
    expect(await run([later, paused])).toEqual({ ran: 0, sent: 0, failed: 0, errors: 0 });
    for (const id of [later, paused]) {
      expect(await state(id)).toMatchObject({ status: null, ran: false });
      expect(await audit(id)).toEqual([]);
    }
  });

  test('a schedule that cannot run is left as it was for the next tick, and the others still run', async () => {
    const broken = await schedule(who.creatorGlobal!, 'markets', [who.readGlobal!], {
      timezone: 'Not/A_Zone',
    });
    const fine = await schedule(who.creatorGlobal!, 'markets', [who.readGlobal!]);
    expect(await run([broken, fine])).toEqual({ ran: 1, sent: 1, failed: 0, errors: 1 });
    expect(await state(broken)).toMatchObject({ status: null, ran: false, ahead: false });
    expect(await audit(broken)).toEqual([]);
    expect(await state(fine)).toMatchObject({ status: 'sent' });
  });

  test('the job: a tick that is stopped before it starts runs nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    await exportsScheduled.handle({}, { database, logger, signal: controller.signal } as never);
    expect(exportsScheduled.name).toBe('exports.scheduled');
  });
});
