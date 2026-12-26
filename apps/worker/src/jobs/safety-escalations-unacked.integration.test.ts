import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { testAdminHolding, type TestAdmin } from '../platform/test-admins';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  ACK_ALERT_MINUTES,
  alertUnackedEscalations,
  createSafetyEscalationsUnacked,
  ESCALATION_UNACKED_TYPE,
} from './safety-escalations-unacked';

// safety.escalations_unacked as app_worker (P-1086, TRX-862; P-1082 #4). Escalations are this
// file's own, made with a fixed created_at, and each run is limited to them (`onlyIds`) with a
// controlled clock: the database is shared in CI. The checks are on this file's own desk admin.

const T0 = new Date('2027-04-01T10:00:00Z');
const after = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

describe.skipIf(!databaseTestsReady)('safety.escalations_unacked', () => {
  let db: Database;
  let desk: TestAdmin;
  let other: TestAdmin;
  let member = '';

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    desk = await testAdminHolding(db.sql, ['safety.escalations']);
    other = await testAdminHolding(db.sql, ['users.read']);
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`unack-${crypto.randomUUID()}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    member = row!.id;
  });
  afterAll(async () => {
    await locked(async () => {
      await db.sql`DELETE FROM safety_escalations WHERE user_id = ${member}`;
      await db.sql`DELETE FROM users WHERE id = ${member}`;
      await desk.remove();
      await other.remove();
    });
    await db.close();
  });

  const escalation = async (status = 'open') => {
    const [row] = await db.sql<{ id: string; public_ref: string }[]>`
      INSERT INTO safety_escalations (user_id, kind, status, created_at)
      VALUES (${member}, 'need_help', ${status}, ${T0.toISOString()}::timestamptz)
      RETURNING id::text AS id, public_ref`;
    return row!;
  };
  const key = (id: string) => `${ESCALATION_UNACKED_TYPE}:${id}`;

  test('an unacknowledged escalation alerts the desk at 5 minutes, not before, and once', async () => {
    const e = await escalation();
    const run = (minutes: number) =>
      alertUnackedEscalations(db, { minutes: 5, now: after(minutes), onlyIds: [e.id] });
    expect((await run(4)).escalations).toBe(0);
    expect(await desk.notices(key(e.id))).toEqual([]);
    expect((await run(5)).escalations).toBe(1);
    expect((await run(6)).escalations).toBe(0);
    expect((await run(60)).escalations).toBe(0);
    expect(await desk.notices(key(e.id))).toEqual([
      {
        type: 'safety.escalation_unacknowledged',
        priority: 1,
        title: `Unacknowledged escalation ${e.public_ref}`,
        link: `/safety/escalations/${e.id}`,
      },
    ]);
    // Only holders of safety.escalations are told.
    expect(await other.notices(key(e.id))).toEqual([]);
  });

  test('an acknowledged, resolved or false-alarm escalation never alerts', async () => {
    const acked = await escalation('acknowledged');
    await db.sql`UPDATE safety_escalations SET acknowledged_at = ${after(2).toISOString()}::timestamptz
                  WHERE id = ${acked.id}`;
    const resolved = await escalation('resolved');
    const falseAlarm = await escalation('false_alarm');
    const ids = [acked.id, resolved.id, falseAlarm.id];
    expect(await alertUnackedEscalations(db, { minutes: 5, now: after(30), onlyIds: ids })).toEqual(
      { escalations: 0, notices: 0 },
    );
    for (const id of ids) expect(await desk.notices(key(id))).toEqual([]);
  });

  test('the job reads safety.ack_alert_minutes (seeded 5) and logs counts only', async () => {
    expect(ACK_ALERT_MINUTES).toEqual({
      key: 'safety.ack_alert_minutes',
      fallback: 5,
      min: 1,
      max: 60,
    });
    const [seeded] = await db.sql<{ value: string }[]>`
      SELECT value #>> '{}' AS value FROM remote_config WHERE key = 'safety.ack_alert_minutes'`;
    expect(seeded?.value).toBe('5');
    const e = await escalation();
    const logger = recordingLogger();
    const job = createSafetyEscalationsUnacked({ run: { now: after(5), onlyIds: [e.id] } });
    expect(job.name).toBe('safety.escalations_unacked');
    await job.handle({}, { database: db, logger });
    expect(await desk.notices(key(e.id))).toHaveLength(1);
    expect(logger.lines.map((l) => [l.message, Object.keys(l.fields ?? {}).sort()])).toEqual([
      ['unacknowledged escalations alerted', ['escalations', 'notices']],
    ]);
  });

  test('migration 0320: the job runs every minute, may run now and is not destructive', async () => {
    const [row] = await db.sql<
      { cron: string; run_now_allowed: boolean; is_destructive: boolean; is_active: boolean }[]
    >`
      SELECT cron, run_now_allowed, is_destructive, is_active FROM worker_jobs
       WHERE name = 'safety.escalations_unacked'`;
    expect({ ...row }).toEqual({
      cron: '* * * * *',
      run_now_allowed: true,
      is_destructive: false,
      is_active: true,
    });
  });
});
