import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, RETENTION_REGISTRY, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { insertSyntheticFaceTemplate } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  createAdminRetentionReads,
  nextRunOf,
  RETENTION_CHECKS,
} from './infrastructure/admin-retention-store';

// MOD-16-API-05c on PostgreSQL (P-0704, TRX-482; GAP-MOD16-56, -57; coordinator rulings of 20 Dec
// 2026): the A36 Retention and Biometrics reads on the admin login. Each compliance check counts
// one more row when a row it should catch is added, and nothing for its near misses; each check's
// plan uses its index. Fixture rows are written by the owner with foreign-key triggers off
// (replica mode), so no match, session or meet-up needs building, and are removed afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && ownerUrl);

describe.skipIf(!ready)('A36 Retention and Biometrics on PostgreSQL (MOD-16-API-05c)', () => {
  let database: Database;
  const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
  const made: { table: string; id: string }[] = [];

  const fixture = async (
    table: string,
    insert: (tx: postgres.TransactionSql) => Promise<string>,
  ) => {
    const id = await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return insert(tx);
    });
    made.push({ table, id });
    return id;
  };
  const counts = async () =>
    Object.fromEntries(
      (await createAdminRetentionReads(database).retention()).checks.map((c) => [c.id, c.count]),
    ) as Record<string, number>;

  beforeAll(() => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      for (const { table, id } of made.reverse()) {
        const key = table === 'face_templates' ? 'user_id' : 'id';
        await tx.unsafe(`DELETE FROM ${table} WHERE ${key} = $1`, [id]);
      }
    });
    await owner.end();
    await database.close();
  });

  test('each check counts one more for a row past its period, and nothing for its near misses (GAP-MOD16-57)', async () => {
    const before = await counts();
    const user = crypto.randomUUID();
    const old = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

    // liveness_videos_overdue: video kept past 30 days (+1 run); a deleted one and a recent one do not count.
    for (const [age, deleted] of [
      [40, false],
      [40, true],
      [10, false],
    ] as const) {
      await fixture('liveness_sessions', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, created_at, video_deleted_at)
          VALUES (${user}::uuid, 'synthetic', ${crypto.randomUUID()}, 1, ${old(age)}::timestamptz,
                  ${deleted ? new Date().toISOString() : null}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    }
    // face_templates_vendor_overdue: withdrawn two days ago, still at the vendor; a ban-held one does not count.
    for (const held of [false, true]) {
      await fixture('face_templates', async (tx) => {
        const id = crypto.randomUUID();
        await insertSyntheticFaceTemplate(tx, {
          userId: id,
          deletedAt: old(2),
          retainedForBan: held,
        });
        return id;
      });
    }
    // intro_voice_notes_overdue: past delete_after by two days, not kept; a kept one does not count.
    for (const kept of [false, true]) {
      await fixture('intro_messages', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, kept, delete_after)
          VALUES (${crypto.randomUUID()}::uuid, ${user}::uuid, 'text', 'Synthetic intro', ${kept},
                  ${old(2)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    }
    // checkin_locations_overdue: a location kept 40 days after the meet-up; one 10 days after does not
    // count, nor (P-0735) one held by a legal hold on its member or by an open escalation.
    const heldMember = crypto.randomUUID();
    await fixture('legal_holds', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${heldMember}::uuid, 'Synthetic court order', ${crypto.randomUUID()}::uuid,
                now() + interval '30 days', 'live')
        RETURNING id::text AS id`;
      return r!.id;
    });
    for (const [age, member, escalation] of [
      [40, user, null],
      [10, user, null],
      [40, heldMember, null],
      [40, user, 'open'],
    ] as const) {
      const meetup = await fixture('meetups', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO meetups (kind, title, created_by, venue_id, starts_at, ends_at, conversation_id)
          VALUES ('date', 'Synthetic meet-up', ${user}::uuid, ${crypto.randomUUID()}::uuid,
                  ${old(age)}::timestamptz, ${old(age - 0.1)}::timestamptz, ${crypto.randomUUID()}::uuid)
          RETURNING id::text AS id`;
        return r!.id;
      });
      const checkin = await fixture('safety_checkins', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, last_coarse_location)
          VALUES (${meetup}::uuid, ${member}::uuid, ${old(age)}::timestamptz,
                  ${old(age)}::timestamptz + interval '15 minutes',
                  'SRID=4326;POINT(3.38 6.52)'::geography)
          RETURNING id::text AS id`;
        return r!.id;
      });
      if (escalation) {
        await fixture('safety_escalations', async (tx) => {
          const [r] = await tx<{ id: string }[]>`
            INSERT INTO safety_escalations (user_id, kind, checkin_id, status)
            VALUES (${member}::uuid, 'missed_checkin', ${checkin}::uuid, ${escalation})
            RETURNING id::text AS id`;
          return r!.id;
        });
      }
    }

    const after = await counts();
    for (const check of RETENTION_CHECKS) {
      expect({ id: check.id, added: after[check.id]! - before[check.id]! }).toEqual({
        id: check.id,
        added: 1,
      });
    }
    const read = await createAdminRetentionReads(database).retention();
    expect(read.checks.every((c) => c.result === (c.count === 0 ? 'pass' : 'fail'))).toBe(true);
    expect(read.checks.map((c) => c.threshold_source.length > 0)).toEqual([true, true, true, true]);
  });

  test('review of #710: each grace boundary, and a held voice note never counts', async () => {
    const before = await counts();
    const user = crypto.randomUUID();
    const at = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    // One day of grace past 30 days: 30.5 days is inside it, 31.5 is past it.
    for (const age of [30.5, 31.5]) {
      await fixture('liveness_sessions', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, created_at)
          VALUES (${user}::uuid, 'synthetic', ${crypto.randomUUID()}, 1, ${at(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
      const meetup = await fixture('meetups', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO meetups (kind, title, created_by, venue_id, starts_at, ends_at, conversation_id)
          VALUES ('date', 'Synthetic meet-up', ${user}::uuid, ${crypto.randomUUID()}::uuid,
                  ${at(age)}::timestamptz, ${at(age - 0.01)}::timestamptz, ${crypto.randomUUID()}::uuid)
          RETURNING id::text AS id`;
        return r!.id;
      });
      await fixture('safety_checkins', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO safety_checkins (meetup_id, user_id, due_at, respond_by, last_coarse_location)
          VALUES (${meetup}::uuid, ${user}::uuid, ${at(age)}::timestamptz,
                  ${at(age)}::timestamptz + interval '15 minutes', 'SRID=4326;POINT(3.38 6.52)'::geography)
          RETURNING id::text AS id`;
        return r!.id;
      });
    }
    // Two overdue voice notes: one in a session a legal hold covers (intro_purge_held), one not.
    const heldMember = '00000000-0000-4000-8000-000000000001';
    const otherMember = crypto.randomUUID();
    await fixture('legal_holds', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${heldMember}::uuid, 'Synthetic hold on an intro', ${crypto.randomUUID()}::uuid,
                now() + interval '30 days', 'live')
        RETURNING id::text AS id`;
      return r!.id;
    });
    for (const heldSession of [true, false]) {
      const session = await fixture('intro_sessions', async (tx) => {
        const [low, high] = heldSession
          ? [heldMember, otherMember]
          : [crypto.randomUUID(), crypto.randomUUID()].sort();
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO intro_sessions (match_id, user_a, user_b, expires_at)
          VALUES (${crypto.randomUUID()}::uuid, ${low!}::uuid, ${high!}::uuid, now())
          RETURNING id::text AS id`;
        return r!.id;
      });
      await fixture('intro_messages', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, kept, delete_after)
          VALUES (${session}::uuid, ${user}::uuid, 'text', 'Synthetic intro', false, ${at(3)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    }
    const after = await counts();
    expect(after.liveness_videos_overdue! - before.liveness_videos_overdue!).toBe(1);
    expect(after.checkin_locations_overdue! - before.checkin_locations_overdue!).toBe(1);
    expect(after.intro_voice_notes_overdue! - before.intro_voice_notes_overdue!).toBe(1);
  });

  test('each check is one query over its index (0213 adds the first and the last)', async () => {
    const expected: Record<string, string> = {
      liveness_videos_overdue: 'idx_liveness_video_due',
      face_templates_vendor_overdue: 'idx_face_templates_vendor_delete',
      intro_voice_notes_overdue: 'idx_intro_msgs_purge',
      checkin_locations_overdue: 'idx_checkins_location_kept',
    };
    for (const check of RETENTION_CHECKS) {
      // Tiny test tables make a sequential scan cheapest whatever the indexes; with it off, the
      // plan shows the index the check can use.
      const plan = await withAdminTx(database, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const rows = (await tx.execute(sql`EXPLAIN ${check.query}`)) as unknown as {
          'QUERY PLAN': string;
        }[];
        return rows.map((r) => r['QUERY PLAN']).join('\n');
      });
      expect({ id: check.id, usesIndex: plan.includes(expected[check.id]!) }).toEqual({
        id: check.id,
        usesIndex: true,
      });
    }
  });

  test('the registry: every rule from DB-06 §5, every job it names exists, ids unique; runs and rows answered', async () => {
    // DB-06 §5's 30 rows, privacy request evidence (P-0759), MOD-12's deleted groups and old
    // invites (P-0765), and group post idempotency keys (P-0835), which DB-06 does not list.
    // P-1053 added the age-check ID rule (DB-06 §4); P-1070 the CMS media rule (DB-06 silent);
    // P-1289 the vendor probe results rule ([DD §13], 30 days; DB-06 silent); P-1324 the security
    // incidents rule (MOD-17 plan §3.1, 7 years; DB-06 silent); P-1321
    // the help votes rule ([TR §16.1], 24 months; DB-06 silent).
    expect(RETENTION_REGISTRY).toHaveLength(39);
    expect(new Set(RETENTION_REGISTRY.map((r) => r.id)).size).toBe(39);
    const names = [...new Set(RETENTION_REGISTRY.flatMap((r) => r.jobs))];
    const found = await owner<{ name: string }[]>`
      SELECT name FROM worker_jobs WHERE name = ANY (${`{${names.join(',')}}`}::text[])`;
    expect(names.filter((n) => !found.some((f) => f.name === n))).toEqual([]);

    const read = await createAdminRetentionReads(database).retention();
    expect(read.rules.map((r) => r.id)).toEqual(RETENTION_REGISTRY.map((r) => r.id));
    for (const job of read.rules.flatMap((r) => r.jobs)) {
      if (!read.runs_available) expect(job.failures_7d).toBeNull();
    }
  });

  test("P-1333 (GAP-MOD16-56): rows affected come from retention.purge's last completed run, per rule", async () => {
    // The queue schema is pg-boss's own, made by the worker; a database without it (CI's
    // verify-db) answers no runs, and so no rows, for every job.
    const [schema] = await owner<{ queue: string | null }[]>`
      SELECT to_regclass('pgboss.queue')::text AS queue`;
    if (!schema!.queue) {
      const read = await createAdminRetentionReads(database).retention();
      expect(read.runs_available).toBe(false);
      expect(read.rules.flatMap((r) => r.jobs).every((j) => j.rows_affected === null)).toBe(true);
      return;
    }
    // As the worker stores it: the job's output, counts per registry rule (`storableOutput`).
    const queued = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pgboss.queue WHERE name = 'retention.purge'`;
    if (queued[0]!.n === 0)
      await owner`SELECT pgboss.create_queue('retention.purge', '{"policy":"standard"}')`;
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO pgboss.job (id, name, data, state, created_on, started_on, completed_on, output)
      VALUES (${id}::uuid, 'retention.purge', '{}', 'completed', now() + interval '1 day',
              now() + interval '1 day', now() + interval '1 day',
              '{"rows_affected":{"support":12,"auth_records":0}}')`;
    try {
      const read = await createAdminRetentionReads(database).retention();
      const purge = (ruleId: string) =>
        read.rules.find((r) => r.id === ruleId)!.jobs.find((j) => j.name === 'retention.purge');
      expect(purge('support')?.rows_affected).toBe(12);
      expect(purge('auth_records')?.rows_affected).toBe(0);
      // A rule retention.purge serves that the run did not count, and a job that counts nothing yet.
      const uncounted = read.rules.find(
        (r) =>
          r.jobs.some((j) => j.name === 'retention.purge') &&
          !['support', 'auth_records'].includes(r.id),
      )!;
      expect(uncounted.jobs.find((j) => j.name === 'retention.purge')?.rows_affected).toBeNull();
      const other = read.rules.flatMap((r) => r.jobs).find((j) => j.name !== 'retention.purge')!;
      expect(other.rows_affected).toBeNull();
    } finally {
      await owner`DELETE FROM pgboss.job WHERE id = ${id}::uuid`;
    }
  });

  test('rule 25, biometrics: counts only; a withdrawal with no template at the vendor is completed', async () => {
    const reads = createAdminRetentionReads(database);
    const before = await reads.biometrics();
    const user = crypto.randomUUID();
    await fixture('face_templates', async (tx) => {
      await insertSyntheticFaceTemplate(tx, { userId: user });
      return user;
    });
    const after = await reads.biometrics();
    expect(after.templates.active - before.templates.active).toBe(1);
    expect(Object.keys(after).sort()).toEqual([
      'ndpc_registration',
      'sessions_awaiting_video_deletion',
      'templates',
      'withdrawals_30d',
    ]);
    expect(JSON.stringify(after)).not.toContain(user);
  });
});

describe('nextRunOf', () => {
  const at = new Date('2026-12-20T10:15:30Z');
  test('daily, hourly and every-n-minutes crons; anything else is null', () => {
    expect(nextRunOf('30 3 * * *', at)?.toISOString()).toBe('2026-12-21T03:30:00.000Z');
    expect(nextRunOf('40 12 * * *', at)?.toISOString()).toBe('2026-12-20T12:40:00.000Z');
    expect(nextRunOf('5 * * * *', at)?.toISOString()).toBe('2026-12-20T11:05:00.000Z');
    expect(nextRunOf('20 * * * *', at)?.toISOString()).toBe('2026-12-20T10:20:00.000Z');
    expect(nextRunOf('*/5 * * * *', at)?.toISOString()).toBe('2026-12-20T10:20:00.000Z');
    expect(nextRunOf('0 3 * * 1', at)).toBeNull();
    expect(nextRunOf('daily', at)).toBeNull();
    expect(nextRunOf(null, at)).toBeNull();
  });
});

describe.skipIf(!ready)('A36 Retention and Biometrics through the app (MOD-16-API-05c)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];

  const makeAdmin = async (label: string, permissions: string[]) => {
    const access = createAdminAccess({ appEnv: 'local', database });
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'retention read test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `retention.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Privacy Admin',
          displayName: label,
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
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    // `privacy.requests` asks for a fresh step-up ([SQL] seed): the session has one.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    return (
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? ''
    );
  };
  const get = (cookie: string, path: string) =>
    app.request(`/admin/v1${path}`, { headers: { cookie, 'cf-connecting-ip': '203.0.113.9' } });

  beforeAll(() => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    const access = createAdminAccess({ appEnv: 'local', database });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        privacyRetention: createAdminRetentionReads(database),
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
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

  test('a privacy.requests holder reads both; anyone else is 403', async () => {
    const officer = await makeAdmin('dpo', ['privacy.requests']);
    const bare = await makeAdmin('reader', ['users.read']);
    const retention = await get(officer, '/privacy/retention');
    expect(retention.status).toBe(200);
    const body = (await retention.json()) as { rules: unknown[]; checks: { id: string }[] };
    expect(body.rules).toHaveLength(39);
    expect(body.checks.map((c) => c.id)).toEqual(RETENTION_CHECKS.map((c) => c.id));
    const biometrics = await get(officer, '/privacy/biometrics');
    expect(biometrics.status).toBe(200);
    expect(await biometrics.json()).toMatchObject({ templates: expect.any(Object) });
    expect((await get(bare, '/privacy/retention')).status).toBe(403);
    expect((await get(bare, '/privacy/biometrics')).status).toBe(403);
  });
});
