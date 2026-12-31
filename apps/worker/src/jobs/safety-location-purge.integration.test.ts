import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CHECKIN_LOCATION_DAYS, createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  LOCATION_PURGE_ACTION,
  purgeCheckinLocations,
  SAFETY_LOCATION_PURGE_JOB,
  safetyLocationPurge,
} from './safety-location-purge';

// `safety.location.purge` as app_worker (P-0735, TRX-513; GAP-MOD13-26; DB-06 §5 row 9). Every
// meet-up and check-in is this file's own and every run names its check-ins (`onlyIds`), as the
// database is shared in CI. An accepted date's check-ins come from 0161's trigger; each test gives
// them a location and moves the meet-up's start into the past.

const run = crypto.randomUUID().slice(0, 8);
const DAY_MS = 86_400_000;

describe('the job', () => {
  test('is safety.location.purge and logs its outcome', async () => {
    expect(safetyLocationPurge.name).toBe(SAFETY_LOCATION_PURGE_JOB);
    const logger = recordingLogger();
    const controller = new AbortController();
    controller.abort();
    const output = await safetyLocationPurge.handle({}, {
      database: {} as Database,
      logger,
      signal: controller.signal,
    } as never);
    // P-1336: stopped at once, so no location was cleared.
    expect(output).toEqual({ rows_affected: { checkin_location: 0 } });
    expect(logger.lines.find((l) => l.message === 'check-in locations purged')?.fields).toEqual({
      cleared: 0,
      batches: 0,
    });
    expect(CHECKIN_LOCATION_DAYS).toBe(30);
  });
});

describe.skipIf(!databaseTestsReady)('safety.location.purge on PostgreSQL', () => {
  let db: Database;
  let n = 0;
  let venue = '';
  let admin = '';

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    const [v] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Purge ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`);
    venue = v!.id;
    const [a] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`slp-${run}@example.com`}, 'Synthetic Counsel', 'Counsel', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`);
    admin = a!.id;
  });
  afterAll(async () => {
    await locked(async () => {
      const members = sql`(SELECT id FROM users WHERE email LIKE ${`slp.${run}.%`})`;
      await db.db.execute(sql`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`);
      await db.db.execute(sql`DELETE FROM safety_escalations WHERE user_id IN ${members}`);
      await db.db.execute(sql`DELETE FROM meetups WHERE venue_id = ${venue}::uuid`);
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`slp.${run}.%`}`);
      await db.db.execute(sql`DELETE FROM admin_users WHERE id = ${admin}::uuid`);
      await db.db.execute(sql`DELETE FROM venues WHERE id = ${venue}::uuid`);
    });
    await db.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`slp.${run}.${n}@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  /**
   * An accepted date that started `daysAgo` days ago, both check-ins holding a location. The date
   * is made in the future (0161's trigger gives both people a check-in) and then moved back.
   */
  const pastDate = async (daysAgo: number) => {
    const [a, b] = [await user(), await user()].sort();
    const [conversation] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, 'open') RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${conversation!.id}::uuid, ${a}::uuid), (${conversation!.id}::uuid, ${b}::uuid)`);
    const start = new Date(Date.now() + DAY_MS).toISOString();
    const end = new Date(Date.now() + DAY_MS + 7_200_000).toISOString();
    const [m] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
      VALUES ('date', 'Coffee', ${a}::uuid, ${conversation!.id}::uuid, ${venue}::uuid,
              ${start}::timestamptz, ${end}::timestamptz, 'accepted')
      RETURNING id::text AS id`);
    const startedAt = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    await db.db.execute(sql`
      UPDATE meetups SET starts_at = ${startedAt}::timestamptz,
                         ends_at = ${startedAt}::timestamptz + interval '2 hours'
       WHERE id = ${m!.id}::uuid`);
    const rows = await db.db.execute<{ id: string; user_id: string }>(sql`
      UPDATE safety_checkins SET last_coarse_location = 'SRID=4326;POINT(3.42 6.43)'::geography
       WHERE meetup_id = ${m!.id}::uuid
      RETURNING id::text AS id, user_id::text AS user_id`);
    expect(rows).toHaveLength(2);
    return rows.map((r) => ({ id: r.id, member: r.user_id }));
  };
  const kept = async (ids: string[]) =>
    Object.fromEntries(
      (
        await db.db.execute<{ id: string; kept: boolean }>(sql`
          SELECT id::text AS id, last_coarse_location IS NOT NULL AS kept FROM safety_checkins
           WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`)
      ).map((r) => [r.id, r.kept]),
    );
  const audits = async () => {
    const [row] = await db.db.execute<{ n: number; cleared: number }>(sql`
      SELECT count(*)::int AS n,
             coalesce(sum((after ->> 'locations_cleared')::int), 0)::int AS cleared
        FROM admin_audit_log WHERE action = ${LOCATION_PURGE_ACTION}`);
    return row!;
  };

  test('rule 20 (DB-06 §5 row 9): past 30 days after the meet-up the location is deleted; before, kept; a second run changes nothing', async () => {
    const old = await pastDate(31);
    const recent = await pastDate(29);
    const ids = [...old, ...recent].map((c) => c.id);
    const before = await audits();
    expect(await purgeCheckinLocations(db, { onlyIds: ids })).toEqual({ cleared: 2, batches: 1 });
    expect(await kept(ids)).toEqual({
      [old[0]!.id]: false,
      [old[1]!.id]: false,
      [recent[0]!.id]: true,
      [recent[1]!.id]: true,
    });
    // One system audit row with the count only.
    const after = await audits();
    expect({ rows: after.n - before.n, cleared: after.cleared - before.cleared }).toEqual({
      rows: 1,
      cleared: 2,
    });
    const [row] = await db.db.execute<{
      actor_kind: string;
      target_id: string | null;
      after: unknown;
    }>(sql`
      SELECT actor_kind::text AS actor_kind, target_id, after FROM admin_audit_log
       WHERE action = ${LOCATION_PURGE_ACTION} ORDER BY created_at DESC LIMIT 1`);
    expect({ ...row }).toEqual({
      actor_kind: 'system',
      target_id: null,
      after: { locations_cleared: 2 },
    });
    // The check-ins themselves stay.
    const [left] = await db.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM safety_checkins WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`);
    expect(left!.n).toBe(4);
    expect(await purgeCheckinLocations(db, { onlyIds: ids })).toEqual({ cleared: 0, batches: 0 });
    expect((await audits()).n).toBe(after.n);
  });

  test('a legal hold on the member keeps the location, pending approval or live; released, it goes', async () => {
    const [live, pending] = await pastDate(40);
    const [released] = await pastDate(40);
    const hold = (member: string, status: string, releasedAt: string | null) =>
      db.db.execute(sql`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status,
                                 released_at, released_by)
        VALUES ('user', ${member}::uuid, 'Synthetic court order', ${admin}::uuid,
                now() + interval '30 days', ${status}, ${releasedAt}::timestamptz,
                ${releasedAt ? admin : null}::uuid)`);
    await hold(live!.member, 'live', null);
    await hold(pending!.member, 'pending_approval', null);
    await hold(released!.member, 'released', new Date().toISOString());
    const ids = [live!.id, pending!.id, released!.id];
    expect(await purgeCheckinLocations(db, { onlyIds: ids })).toEqual({ cleared: 1, batches: 1 });
    expect(await kept(ids)).toEqual({
      [live!.id]: true,
      [pending!.id]: true,
      [released!.id]: false,
    });
  });

  test('an escalation still being worked keeps the location; resolved or a false alarm, it goes', async () => {
    const statuses = [
      'open',
      'acknowledged',
      'contacted_member',
      'contacted_authorities',
      'resolved',
      'false_alarm',
    ] as const;
    const rows: { id: string; status: string }[] = [];
    for (let i = 0; i < statuses.length; i += 2) {
      const pair = await pastDate(35);
      for (const [j, checkin] of pair.entries()) {
        const status = statuses[i + j]!;
        await db.db.execute(sql`
          INSERT INTO safety_escalations (user_id, kind, checkin_id, status)
          VALUES (${checkin.member}::uuid, 'missed_checkin', ${checkin.id}::uuid, ${status})`);
        rows.push({ id: checkin.id, status });
      }
    }
    expect(await purgeCheckinLocations(db, { onlyIds: rows.map((r) => r.id) })).toEqual({
      cleared: 2,
      batches: 1,
    });
    const state = await kept(rows.map((r) => r.id));
    expect(Object.fromEntries(rows.map((r) => [r.status, state[r.id]]))).toEqual({
      open: true,
      acknowledged: true,
      contacted_member: true,
      contacted_authorities: true,
      resolved: false,
      false_alarm: false,
    });
  });

  test('batches: five expired locations with a batch of two take three transactions', async () => {
    const ids = [...(await pastDate(45)), ...(await pastDate(45)), ...(await pastDate(45))]
      .map((c) => c.id)
      .slice(0, 5);
    expect(await purgeCheckinLocations(db, { batchSize: 2, onlyIds: ids })).toEqual({
      cleared: 5,
      batches: 3,
    });
    expect(Object.values(await kept(ids))).toEqual([false, false, false, false, false]);
  });
});
