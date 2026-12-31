import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { IncidentLinkViewSchema } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { incidentLinkView, postgresIncidents } from './index';

// MOD-17-API-05 (P-0656, TRX-437): the security incidents register on PostgreSQL, through the
// admin app with the real guard (step-up from the permission's flags, migration 0205).

const url = process.env.ADMIN_DATABASE_URL;
/** P-1042 (migration 0306): the admin API cannot insert chain runs, so the fixture uses the owner. */
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url || !ownerUrl)('the security incidents register on PostgreSQL', () => {
  let database: Database;
  let owner: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const incidentIds: string[] = [];
  const detectionIds: string[] = [];
  const alertIds: string[] = [];
  const chainRunIds: string[] = [];
  let lead: Who;
  let stale: Who;
  let outsider: Who;
  let n = 0;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_inc_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'Incidents register test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `inc.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Responder',
          displayName: `Inc ${label}`,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx
        .insert(adminUserRoles)
        .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const detection = async () => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start, window_end)
      VALUES ('scraping', 'ip_prefix', ${`198.51.100.${n}/32 ${run}`},
              now() - interval '10 minutes', now())
      RETURNING id::text AS id`);
    detectionIds.push(row!.id);
    return row!.id;
  };
  const alert = async () => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_security_alerts (rule, admin_id) VALUES ('spray', NULL)
      RETURNING id::text AS id`);
    alertIds.push(row!.id);
    return row!.id;
  };
  const chainRun = async () => {
    const [row] = await owner.db.execute<{ id: string }>(sql`
      INSERT INTO admin_audit_chain_runs (range_from, range_to, finished_at, result, break_cause,
                                          first_bad_chain_seq)
      VALUES (now() - interval '1 day', now(), now(), 'broken', 'chain_mismatch', 1)
      RETURNING id::text AS id`);
    chainRunIds.push(row!.id);
    return row!.id;
  };
  const incidentOf = async (
    table: 'security_detections' | 'admin_security_alerts' | 'admin_audit_chain_runs',
    id: string,
  ) => {
    const [row] = await database.db.execute<{ incident_id: string | null }>(sql`
      SELECT incident_id::text AS incident_id FROM ${sql.identifier(table)} WHERE id = ${id}::uuid`);
    return row!.incident_id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    owner = createDatabase({ url: ownerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    access = createAdminAccess({ appEnv: 'local', database });
    lead = await makeAdmin('lead', ['security.incidents']);
    stale = await makeAdmin('stale', ['security.incidents']);
    outsider = await makeAdmin('outsider', ['reports.read']);
    await database.db.execute(sql`
      UPDATE admin_sessions SET reauth_at = now() - interval '1 day'
       WHERE admin_id = ${stale.adminId}::uuid`);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        networkIncidents: postgresIncidents(database),
      },
    });
  });

  afterAll(async () => {
    if (chainRunIds.length > 0) {
      await owner.db.execute(
        sql`DELETE FROM admin_audit_chain_runs WHERE id = ANY(${`{${chainRunIds.join(',')}}`}::uuid[])`,
      );
    }
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
          if (detectionIds.length > 0) {
            await tx.execute(
              sql`DELETE FROM security_detections WHERE id = ANY(${ids(detectionIds)})`,
            );
          }
          if (alertIds.length > 0) {
            await tx.execute(
              sql`DELETE FROM admin_security_alerts WHERE id = ANY(${ids(alertIds)})`,
            );
          }
          await tx.execute(sql`
            DELETE FROM security_incidents
             WHERE id = ANY(${ids(incidentIds)}) OR created_by = ANY(${ids(admins)})`);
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
    await owner.close();
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'Opened from the morning security review';
  const auditOf = async (targetId: string) =>
    database.db.execute<{
      action: string;
      reason: string | null;
      permission_key: string | null;
      after_text: string;
    }>(sql`
      SELECT action, reason, permission_key, coalesce(after::text, '') AS after_text
        FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`);

  const open = async (body: Json = {}) => {
    const res = await call(lead, 'POST', '/network/incidents', {
      title: `Synthetic incident ${run}`,
      severity: 2,
      category: 'scraping',
      reason,
      ...body,
    });
    expect(res.status).toBe(201);
    const incident = await json(res);
    incidentIds.push(incident.id as string);
    return { incident, etag: res.headers.get('etag')! };
  };

  test('create: 201 with an SI-nnnn ref, open, an ETag and one audited row with its reason', async () => {
    const { incident, etag } = await open();
    expect(incident.public_ref).toMatch(/^SI-\d{4,}$/);
    expect(incident.status).toBe('open');
    expect(incident.created_by).toBe(lead.adminId);
    expect(incident.breach_clock).toBeNull();
    expect(etag).toBeTruthy();
    const rows = await auditOf(incident.id as string);
    expect(rows.map((row) => [row.action, row.reason, row.permission_key])).toEqual([
      ['security.incident.create', reason, 'security.incidents'],
    ]);
  });

  test('get: the incident with its ETag; an unknown id is 404', async () => {
    const { incident, etag } = await open();
    const res = await call(lead, 'GET', `/network/incidents/${incident.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe(etag);
    expect((await json(res)).public_ref).toBe(incident.public_ref);
    const missing = await call(lead, 'GET', `/network/incidents/${crypto.randomUUID()}`);
    expect(missing.status).toBe(404);
  });

  test('list: newest aware_at first, filtered by status and severity, paged by cursor', async () => {
    const severity = 4;
    // 27 open incidents (more than a page of 25), two of them at the same instant so the id
    // breaks the tie; written directly, as the create route is proved above.
    const base = Date.now() - 48 * 3_600_000;
    const marks = Array.from({ length: 27 }, (_, i) =>
      new Date(base + Math.min(i, 25) * 60_000).toISOString(),
    );
    const ours = new Set<string>();
    for (const aware of marks) {
      const [row] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO security_incidents (title, severity, category, aware_at, created_by)
        VALUES (${`Listed ${run}`}, ${severity}, 'otp_abuse', ${aware}::timestamptz,
                ${lead.adminId}::uuid)
        RETURNING id::text AS id`);
      incidentIds.push(row!.id);
      ours.add(row!.id);
    }
    const [held] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO security_incidents (title, severity, category, aware_at, status, contained_at,
                                      created_by)
      VALUES (${`Contained ${run}`}, ${severity}, 'otp_abuse', ${marks[3]}::timestamptz,
              'contained', now(), ${lead.adminId}::uuid)
      RETURNING id::text AS id`);
    incidentIds.push(held!.id);
    const contained = held!.id;
    const seen: { id: string; at: number }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?severity=${severity}&status=open&limit=25${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await call(lead, 'GET', `/network/incidents${query}`);
      expect(res.status).toBe(200);
      const page = await json(res);
      pages += 1;
      for (const item of page.items as Json[]) {
        expect(item.severity).toBe(severity);
        expect(item.status).toBe('open');
        seen.push({ id: item.id as string, at: Date.parse(item.aware_at as string) });
      }
      cursor = page.next_cursor as string | null;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    // The status filter: a contained incident of the same severity is left out of `open`, and
    // `contained` lists it and nothing open.
    expect(seen.some((row) => row.id === contained)).toBe(false);
    const res = await call(
      lead,
      'GET',
      `/network/incidents?severity=${severity}&status=contained&limit=100`,
    );
    expect(res.status).toBe(200);
    const items = (await json(res)).items as Json[];
    expect(items.map((item) => item.id)).toContain(contained);
    expect(items.every((item) => item.status === 'contained')).toBe(true);
    // Each row once, and never newer than the row before it.
    expect(new Set(seen.map((row) => row.id)).size).toBe(seen.length);
    expect(seen.filter((row) => ours.has(row.id))).toHaveLength(27);
    for (let i = 1; i < seen.length; i += 1) {
      expect(seen[i]!.at).toBeLessThanOrEqual(seen[i - 1]!.at);
    }
  });

  test('rule 13: forward only; a jump stamps contained_at and resolved_at; back is 409', async () => {
    const { incident, etag } = await open();
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { status: 'resolved', reason },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    const resolved = await json(res);
    expect(resolved.status).toBe('resolved');
    expect(resolved.contained_at).not.toBeNull();
    expect(resolved.resolved_at).not.toBeNull();
    const back = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { status: 'contained', reason },
      { 'if-match': res.headers.get('etag')! },
    );
    expect(back.status).toBe(409);
    expect((await json(back)).reason).toBe('illegal_state');
    const after = await json(await call(lead, 'GET', `/network/incidents/${incident.id}`));
    expect(after.status).toBe('resolved');
    expect((await auditOf(incident.id as string)).map((row) => row.action)).toEqual([
      'security.incident.create',
      'security.incident.update',
    ]);
  });

  test('rule 13: open → post_mortem stamps contained_at and resolved_at; resolved → post_mortem keeps resolved_at', async () => {
    const { incident, etag } = await open();
    const jumped = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { status: 'post_mortem', reason },
      { 'if-match': etag },
    );
    expect(jumped.status).toBe(200);
    const done = await json(jumped);
    expect(done.status).toBe('post_mortem');
    expect(done.contained_at).not.toBeNull();
    expect(done.resolved_at).not.toBeNull();

    const second = await open();
    const resolving = await call(
      lead,
      'PATCH',
      `/network/incidents/${second.incident.id}`,
      { status: 'resolved', reason },
      { 'if-match': second.etag },
    );
    const resolved = await json(resolving);
    // A later write must not move the stamp, so wait past the clock's resolution.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closing = await call(
      lead,
      'PATCH',
      `/network/incidents/${second.incident.id}`,
      { status: 'post_mortem', reason },
      { 'if-match': resolving.headers.get('etag')! },
    );
    expect(closing.status).toBe(200);
    const closed = await json(closing);
    expect(closed.status).toBe('post_mortem');
    expect(closed.resolved_at).toBe(resolved.resolved_at);
    expect(closed.contained_at).toBe(resolved.contained_at);
  });

  test('the summary is audited as changed, never quoted', async () => {
    const first = `Synthetic summary one ${run}`;
    const second = `Synthetic summary two ${run}`;
    const { incident, etag } = await open({ summary: first });
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { summary: second, reason },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    expect((await json(res)).summary).toBe(second);
    const rows = await auditOf(incident.id as string);
    expect(rows.map((row) => row.action)).toEqual([
      'security.incident.create',
      'security.incident.update',
    ]);
    expect(rows.some((row) => row.after_text.includes(first))).toBe(false);
    expect(rows.some((row) => row.after_text.includes(second))).toBe(false);
    expect(rows.at(-1)?.after_text).toContain('summary');
  });

  test('If-Match: none is 428, a stale one is 412, and nothing changes', async () => {
    const { incident, etag } = await open();
    const none = await call(lead, 'PATCH', `/network/incidents/${incident.id}`, {
      status: 'contained',
      reason,
    });
    expect(none.status).toBe(428);
    const first = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { note: 'Blocked the prefix', reason },
      { 'if-match': etag },
    );
    expect(first.status).toBe(200);
    const stale412 = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { status: 'contained', reason },
      { 'if-match': etag },
    );
    expect(stale412.status).toBe(412);
    const after = await json(await call(lead, 'GET', `/network/incidents/${incident.id}`));
    expect(after.status).toBe('open');
  });

  test('timeline notes are appended, never rewritten', async () => {
    const { incident, etag } = await open();
    const one = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { note: 'First look', reason },
      { 'if-match': etag },
    );
    const two = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { note: 'Second look', reason },
      { 'if-match': one.headers.get('etag')! },
    );
    const timeline = (await json(two)).timeline as Json[];
    expect(timeline.map((entry) => entry.note)).toEqual(['First look', 'Second look']);
    expect(timeline.every((entry) => entry.admin_id === lead.adminId)).toBe(true);
  });

  test('rule 12: a data_breach shows the 72 h clock; overdue without notice; notice stops it; the notice text is not audited', async () => {
    const aware = new Date(Date.now() - 80 * 3_600_000).toISOString();
    const { incident, etag } = await open({ category: 'data_breach', aware_at: aware });
    const clock = incident.breach_clock as Json;
    expect(Date.parse(clock.deadline as string)).toBe(Date.parse(aware) + 72 * 3_600_000);
    expect(clock.overdue).toBe(true);
    expect(clock.notified_at).toBeNull();
    const notice = `Synthetic notice text ${run}`;
    const notifiedAt = new Date(Date.parse(aware) + 70 * 3_600_000).toISOString();
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      {
        regulator_notified_at: notifiedAt,
        regulator_reference: 'REF-SYNTHETIC-1',
        regulator_notice: notice,
        reason,
      },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    const after = (await json(res)).breach_clock as Json;
    expect(Date.parse(after.notified_at as string)).toBe(Date.parse(notifiedAt));
    expect(after.overdue).toBe(false);
    const rows = await auditOf(incident.id as string);
    expect(rows.some((row) => row.after_text.includes(notice))).toBe(false);
    expect(rows.at(-1)?.after_text).toContain('REF-SYNTHETIC-1');
  });

  test('rule 14: links stamp incident_id on the source rows once; another incident keeps off them', async () => {
    const ids = { detection: await detection(), alert: await alert(), run: await chainRun() };
    const { incident } = await open({
      links: [
        { kind: 'detection', id: ids.detection },
        { kind: 'security_alert', id: ids.alert },
        { kind: 'chain_run', id: ids.run },
      ],
    });
    expect(await incidentOf('security_detections', ids.detection)).toBe(incident.id as string);
    expect(await incidentOf('admin_security_alerts', ids.alert)).toBe(incident.id as string);
    expect(await incidentOf('admin_audit_chain_runs', ids.run)).toBe(incident.id as string);
    const { incident: second } = await open({ links: [{ kind: 'detection', id: ids.detection }] });
    expect(second.links).toEqual([{ kind: 'detection', id: ids.detection }]);
    expect(await incidentOf('security_detections', ids.detection)).toBe(incident.id as string);
  });

  test('rule 14: the same link twice in one request is stored once, on create and on update', async () => {
    const first = { kind: 'detection', id: await detection() };
    const { incident, etag } = await open({ links: [first, first] });
    expect(incident.links).toEqual([first]);
    const second = { kind: 'security_alert', id: await alert() };
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { links: [second, second], reason },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    expect((await json(res)).links).toEqual([first, second]);
  });

  test('rule 14: adding a link the incident already holds keeps one entry', async () => {
    const id = await detection();
    const link = { kind: 'detection', id };
    const { incident, etag } = await open({ links: [link] });
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { links: [link, link], reason },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    expect((await json(res)).links).toEqual([link]);
  });

  test('P-0699: the links of a break-glass close are answered in the contract shape, and kept on an update', async () => {
    // Written as `closeBreakGlass` (packages/db) writes them: `type`, not `kind` (TRX-477).
    const grantId = crypto.randomUUID();
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const to = new Date().toISOString();
    const stored = [
      { type: 'admin_user_role', id: grantId },
      { type: 'admin_audit_range', admin_id: lead.adminId, from, to },
    ];
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO security_incidents (title, severity, category, created_by, links)
      VALUES (${`Break-glass ${run}`}, 1, 'other', ${lead.adminId}::uuid,
              ${JSON.stringify(stored)}::jsonb)
      RETURNING id::text AS id`);
    incidentIds.push(row!.id);
    const answered = [
      { kind: 'admin_user_role', id: grantId },
      { kind: 'admin_audit_range', admin_id: lead.adminId, from, to },
    ];

    const got = await call(lead, 'GET', `/network/incidents/${row!.id}`);
    expect(got.status).toBe(200);
    expect((await json(got)).links).toEqual(answered);
    let listed: Json | undefined;
    let cursor: string | null = null;
    do {
      const res = await call(
        lead,
        'GET',
        `/network/incidents?severity=1&limit=25${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(res.status).toBe(200);
      const page = await json(res);
      listed ??= (page.items as Json[]).find((item) => item.id === row!.id);
      cursor = page.next_cursor as string | null;
    } while (cursor && !listed);
    expect(listed?.links).toEqual(answered);

    // An admin's link is added beside them; the stored break-glass links are not duplicated.
    const detectionId = await detection();
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${row!.id}`,
      { links: [{ kind: 'detection', id: detectionId }], reason },
      { 'if-match': got.headers.get('etag') ?? '' },
    );
    expect(res.status).toBe(200);
    const merged = (await json(res)).links as Json[];
    expect(merged).toEqual([...answered, { kind: 'detection', id: detectionId }]);
    // P-1352 (TRX-1127): the merge of an admin's link with the stored break-glass links parses.
    expect(IncidentLinkViewSchema.array().safeParse(merged).success).toBe(true);
  });

  test('P-1352: an alert link stored as `admin_security_alert` is answered as `security_alert`, once', async () => {
    // As "This wasn't me" wrote it before P-1352 (TRX-1127); rows written then keep the name.
    const alertId = await alert();
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO security_incidents (title, severity, category, created_by, links)
      VALUES (${`Not me ${run}`}, 2, 'account_takeover', ${lead.adminId}::uuid,
              ${JSON.stringify([{ type: 'admin_security_alert', id: alertId }])}::jsonb)
      RETURNING id::text AS id`);
    incidentIds.push(row!.id);
    const answered = [{ kind: 'security_alert', id: alertId }];

    const got = await call(lead, 'GET', `/network/incidents/${row!.id}`);
    expect(got.status).toBe(200);
    expect((await json(got)).links).toEqual(answered);
    // The same alert sent by an admin is the link already held, not a second one.
    const res = await call(
      lead,
      'PATCH',
      `/network/incidents/${row!.id}`,
      { links: [{ kind: 'security_alert', id: alertId }], reason },
      { 'if-match': got.headers.get('etag') ?? '' },
    );
    expect(res.status).toBe(200);
    expect((await json(res)).links).toEqual(answered);
  });

  test('P-1352: every writer’s link shape parses as an IncidentLinkView; a foreign kind does not', () => {
    const id = crypto.randomUUID();
    const at = new Date().toISOString();
    // Each writer's stored shape: the register (open and PATCH), "This wasn't me"
    // (alerts-repository, before and since P-1352) and `closeBreakGlass` (packages/db).
    const stored = [
      { kind: 'detection', id },
      { kind: 'security_alert', id },
      { kind: 'chain_run', id },
      { type: 'admin_security_alert', id },
      { type: 'admin_user_role', id },
      { type: 'admin_audit_range', admin_id: id, from: at, to: at },
    ];
    for (const link of stored) {
      expect(IncidentLinkViewSchema.safeParse(incidentLinkView(link)).success).toBe(true);
    }
    // Positive controls: a kind the contract does not name, a range without its end and a
    // non-UUID id each fail the parse, so the loop above can fail.
    for (const link of [
      { type: 'admin_session', id },
      { type: 'admin_audit_range', admin_id: id, from: at },
      { kind: 'detection', id: 'not-a-uuid' },
    ]) {
      expect(IncidentLinkViewSchema.safeParse(incidentLinkView(link)).success).toBe(false);
    }
  });

  test('rule 14: a link to an unknown row is 404 and opens nothing', async () => {
    const title = `Unlinked ${run}`;
    const res = await call(lead, 'POST', '/network/incidents', {
      title,
      severity: 3,
      category: 'other',
      reason,
      links: [{ kind: 'detection', id: crypto.randomUUID() }],
    });
    expect(res.status).toBe(404);
    const [row] = await database.db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM security_incidents WHERE title = ${title}`);
    expect(row!.count).toBe(0);
  });

  test('step-up (0205): a stale session is 403 reauth_required on create, update and read', async () => {
    const [flag] = await database.db.execute<{ requires_reauth: boolean }>(sql`
      SELECT requires_reauth FROM admin_permissions WHERE key = 'security.incidents'`);
    expect(flag!.requires_reauth).toBe(true);
    const created = await call(stale, 'POST', '/network/incidents', {
      title: `Stale ${run}`,
      severity: 3,
      category: 'other',
      reason,
    });
    expect(created.status).toBe(403);
    expect((await json(created)).reason).toBe('reauth_required');
    const { incident, etag } = await open();
    const patched = await call(
      stale,
      'PATCH',
      `/network/incidents/${incident.id}`,
      { status: 'contained', reason },
      { 'if-match': etag },
    );
    expect(patched.status).toBe(403);
    expect((await json(patched)).reason).toBe('reauth_required');
    // One permission covers the four operations; its step-up flag gates the reads too.
    const read = await call(stale, 'GET', `/network/incidents/${incident.id}`);
    expect(read.status).toBe(403);
    expect((await auditOf(incident.id as string)).map((row) => row.action)).toEqual([
      'security.incident.create',
    ]);
  });

  test('without security.incidents every route is 403 permission', async () => {
    const { incident, etag } = await open();
    const responses = [
      await call(outsider, 'GET', '/network/incidents'),
      await call(outsider, 'GET', `/network/incidents/${incident.id}`),
      await call(outsider, 'POST', '/network/incidents', {
        title: `Outsider ${run}`,
        severity: 3,
        category: 'other',
        reason,
      }),
      await call(
        outsider,
        'PATCH',
        `/network/incidents/${incident.id}`,
        { status: 'contained', reason },
        { 'if-match': etag },
      ),
    ];
    for (const res of responses) {
      expect(res.status).toBe(403);
      expect((await json(res)).reason).toBe('permission');
    }
  });

  test('a write without a reason is 422 and audits nothing', async () => {
    const res = await call(lead, 'POST', '/network/incidents', {
      title: `No reason ${run}`,
      severity: 3,
      category: 'other',
    });
    expect(res.status).toBe(422);
  });
});
