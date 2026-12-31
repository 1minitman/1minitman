import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { PgBoss } from 'pg-boss';
import { CHECKIN_ESCALATE_JOB } from '../jobs/checkin-jobs';
import type { Catalogue } from './catalogue';
import { checkEscalateStaleness, ESCALATE_STALE_TYPE } from './escalate-staleness';
import { databaseTestsReady, queueUrl, testJobName, workerUrl } from './test-database';

// P-1089 (TRX-865; MOD-13-OPS-01): the `checkin.escalate` staleness poll on the real queue. Each
// test has queues of its own (pg-boss completes their jobs, read back through the queue login)
// and a catalogue answer of its own; the bell rows are written in a transaction that is rolled
// back, to a super admin and a safety-desk admin of its own.

class Rollback {
  constructor(readonly value: unknown) {}
}

const catalogue = (isActive: boolean): Pick<Catalogue, 'get'> => ({
  get: (name) =>
    Promise.resolve({
      name,
      cron: '* * * * *',
      isActive,
      runNowAllowed: false,
      isDestructive: false,
      retryLimit: 2,
      retryDelaySeconds: 1,
    }),
});
const MINUTE = 60_000;

describe.skipIf(!databaseTestsReady)('the checkin.escalate staleness poll (P-1089)', () => {
  let database: Database;
  let boss: PgBoss;
  let started = false;
  const queues: string[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    boss = new PgBoss({
      connectionString: queueUrl ?? '',
      createSchema: false,
      schedule: false,
      supervise: false,
    });
    await boss.start();
    started = true;
  }, 120_000);
  afterAll(async () => {
    if (started) {
      for (const name of queues) await boss.deleteQueue(name);
      await boss.stop({ graceful: false, timeout: 2_000 });
    }
    await database.close();
  });

  const queue = async () => {
    const name = testJobName('escalate');
    await boss.createQueue(name);
    queues.push(name);
    return name;
  };
  const completeRun = async (name: string) => {
    const id = (await boss.send(name, {}, { retryLimit: 0 }))!;
    const [claimed] = await boss.fetch(name);
    expect(claimed?.id).toBe(id);
    await boss.complete(name, id);
    const job = await boss.getJobById(name, id);
    expect(job?.state).toBe('completed');
    return job!.completedOn!;
  };

  const rolledBack = async <T>(fn: (tx: QuerySql) => Promise<T>): Promise<T> => {
    try {
      await database.sql.begin(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };

  /** A super admin, a `safety.escalations` holder and an admin with neither. */
  const people = async (tx: QuerySql) => {
    const admin = async (label: string) => {
      const id = crypto.randomUUID();
      await tx`
        INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
        VALUES (${id}, ${`p1089-stale-${label}-${id}@example.com`}, 'Synthetic Admin', 'Tester',
                'active', 'not-a-real-hash')`;
      return id;
    };
    const superAdmin = await admin('super');
    await tx`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${superAdmin}, r.id, 'global' FROM admin_roles r WHERE r.key = 'super_admin'`;
    const desk = await admin('desk');
    const role = crypto.randomUUID();
    await tx`INSERT INTO admin_roles (id, key, name, description)
             VALUES (${role}, ${`t_p_${role.slice(0, 8).replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!)}`},
                     'P-1089 desk', 'P-1089 synthetic safety desk role')`;
    await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
             VALUES (${role}, 'safety.escalations')`;
    await tx`INSERT INTO admin_user_roles (admin_id, role_id) VALUES (${desk}, ${role})`;
    const bystander = await admin('other');
    return { superAdmin, desk, bystander };
  };
  const bell = async (tx: QuerySql, adminId: string) =>
    (
      await tx<
        { type: string; priority: number; title: string; link: string; dedupe_key: string }[]
      >`
        SELECT type, priority, title, link, dedupe_key FROM admin_notifications
         WHERE admin_id = ${adminId}::uuid AND type = ${ESCALATE_STALE_TYPE}
         ORDER BY created_at, dedupe_key`
    ).map((row) => ({ ...row }));

  const poll = (tx: QuerySql, jobName: string, active: boolean, now: Date) =>
    checkEscalateStaleness({
      queue: boss.getDb(),
      sql: tx,
      catalogue: catalogue(active),
      now,
      jobName,
    });

  test('a recent completed run is not stale; none for 3 minutes is, to the desk and the super admins, priority 1, once', async () => {
    const name = await queue();
    const done = await completeRun(name);
    const out = await rolledBack(async (tx) => {
      const who = await people(tx);
      // The super_admin role holds every permission (0001); without safety.escalations here, the
      // super admin is reached only as a super admin, so that path is proved on its own.
      await tx`
        DELETE FROM admin_role_permissions rp USING admin_roles r
         WHERE rp.role_id = r.id AND r.key = 'super_admin'
           AND rp.permission_key = 'safety.escalations'`;
      const fresh = await poll(tx, name, true, new Date(done.getTime() + 3 * MINUTE - 1000));
      const stale = await poll(tx, name, true, new Date(done.getTime() + 3 * MINUTE));
      const later = await poll(tx, name, true, new Date(done.getTime() + 9 * MINUTE));
      return {
        fresh,
        stale,
        later,
        desk: await bell(tx, who.desk),
        superAdmin: await bell(tx, who.superAdmin),
        bystander: await bell(tx, who.bystander),
      };
    });
    expect(out.fresh).toEqual({ stale: false, reason: null, notified: 0 });
    expect(out.stale.reason).toBe('no_run');
    expect(out.stale.notified).toBeGreaterThanOrEqual(2);
    expect(out.later).toEqual({ stale: true, reason: 'no_run', notified: 0 });
    const expected = [
      {
        type: ESCALATE_STALE_TYPE,
        priority: 1,
        title: name,
        link: '/platform/jobs',
        dedupe_key: `${ESCALATE_STALE_TYPE}:${name}:${done.toISOString()}`,
      },
    ];
    expect(out.desk).toEqual(expected);
    expect(out.superAdmin).toEqual(expected);
    expect(out.bystander).toEqual([]);
  });

  test('a run completing ends the episode: the next staleness is alerted again', async () => {
    const name = await queue();
    const first = await completeRun(name);
    const out = await rolledBack(async (tx) => {
      const who = await people(tx);
      const staleFirst = await poll(tx, name, true, new Date(first.getTime() + 4 * MINUTE));
      const second = await completeRun(name);
      const recovered = await poll(tx, name, true, new Date(second.getTime() + MINUTE));
      const staleSecond = await poll(tx, name, true, new Date(second.getTime() + 4 * MINUTE));
      return {
        second,
        staleFirst,
        recovered,
        staleSecond,
        keys: (await bell(tx, who.desk)).map((row) => row.dedupe_key),
      };
    });
    expect(out.staleFirst.notified).toBeGreaterThanOrEqual(2);
    expect(out.recovered.stale).toBe(false);
    expect(out.staleSecond.notified).toBeGreaterThanOrEqual(2);
    expect(out.keys).toEqual([
      `${ESCALATE_STALE_TYPE}:${name}:${first.toISOString()}`,
      `${ESCALATE_STALE_TYPE}:${name}:${out.second.toISOString()}`,
    ]);
  });

  test('switched off, it alerts even though the skipped runs still complete; switched on, the same run is fresh (control)', async () => {
    const name = await queue();
    const done = await completeRun(name);
    const now = new Date(done.getTime() + MINUTE);
    const out = await rolledBack(async (tx) => {
      const who = await people(tx);
      const on = await poll(tx, name, true, now);
      const off = await poll(tx, name, false, now);
      // Later the same UTC day: nothing more; the next day: a reminder (no time of the switch).
      const dayEnd = new Date(`${now.toISOString().slice(0, 10)}T23:59:59.999Z`);
      const offAgain = await poll(tx, name, false, dayEnd);
      const nextDay = await poll(tx, name, false, new Date(dayEnd.getTime() + 1));
      return { on, off, offAgain, nextDay, desk: await bell(tx, who.desk) };
    });
    expect(out.on.stale).toBe(false);
    expect(out.off.reason).toBe('off');
    expect(out.off.notified).toBeGreaterThanOrEqual(2);
    expect(out.offAgain.notified).toBe(0);
    expect(out.nextDay.notified).toBeGreaterThanOrEqual(2);
    const day = now.toISOString().slice(0, 10);
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 60 * MINUTE)
      .toISOString()
      .slice(0, 10);
    expect(out.desk.map((row) => row.dedupe_key)).toEqual([
      `${ESCALATE_STALE_TYPE}:${name}:off:${day}`,
      `${ESCALATE_STALE_TYPE}:${name}:off:${next}`,
    ]);
  });

  test('a queue that never completed a run: stale 3 minutes after the queue was made, not before', async () => {
    const name = await queue();
    const { rows } = await boss
      .getDb()
      .executeSql(`SELECT created_on FROM pgboss.queue WHERE name = $1`, [name]);
    const created = new Date((rows[0] as { created_on: string | Date }).created_on);
    const out = await rolledBack(async (tx) => {
      await people(tx);
      return {
        early: await poll(tx, name, true, new Date(created.getTime() + 3 * MINUTE - 1000)),
        late: await poll(tx, name, true, new Date(created.getTime() + 3 * MINUTE)),
      };
    });
    expect(out.early.stale).toBe(false);
    expect(out.late.reason).toBe('no_run');
  });

  test('by default the poll watches checkin.escalate', () => {
    expect(CHECKIN_ESCALATE_JOB).toBe('checkin.escalate');
  });
});
