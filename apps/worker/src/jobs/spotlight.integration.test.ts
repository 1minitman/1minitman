import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import {
  databaseTestsReady,
  locked,
  locking,
  LOCK_WAIT_MS,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { scheduleSpotlight, spotlightSchedule } from './spotlight-schedule';
import {
  createSpotlightStart,
  spotlightRedisFromEnv,
  startSpotlight,
  type SpotlightRedis,
} from './spotlight-start';

// spotlight.schedule and spotlight.start as app_worker (MOD-07-WRK-02, P-0436, TRX-240; rule 23;
// GAP-MOD07-05, GAP-MOD07-29). Runs are limited to this file's members and turns (the database is
// shared in CI) and use a fixed clock. The Spotlight keys are set inside the shared-tables lock and
// put back to not set.

const run = crypto.randomUUID().slice(0, 8);
/** A Sunday: the current week's rotations (28, 30 Dec, 1 Jan) are past, the next week's ahead. */
const SUNDAY = new Date('2027-01-03T12:00:00Z');
const WINDOW = { start_hour: 19, end_hour: 21 };

/** A Redis double recording each command. */
const recordingRedis = (fail = false) => {
  const commands: string[][] = [];
  let closed = 0;
  const redis: SpotlightRedis = {
    send: (command, args) => {
      if (fail) return Promise.reject(new Error('redis down'));
      commands.push([command, ...args]);
      return Promise.resolve(1);
    },
    close: () => {
      closed += 1;
    },
  };
  return { redis, commands, closed: () => closed };
};

describe.skipIf(!databaseTestsReady)('Spotlight jobs', () => {
  let db: Database;
  /** Config is changed as the owner: the worker only reads it (migration 0095). */
  let configOwner: Database;
  let n = 0;
  let cityId = 0;

  const setConfig = (key: string, value: unknown) =>
    configOwner.db.execute(sql`
      UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb WHERE key = ${key}`);
  /** Spotlight on for the body (19:00–21:00 local, 30-minute turns), off again after. */
  const withSpotlightOn = async (body: () => Promise<void>) => {
    await setConfig('spotlight.peak_window', WINDOW);
    await setConfig('spotlight.turn_minutes', 30);
    try {
      await body();
    } finally {
      await setConfig('spotlight.peak_window', null);
      await setConfig('spotlight.turn_minutes', null);
    }
  };

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    configOwner = createDatabase({
      url: migrationUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
    const [city] = await db.db.execute<{ id: number }>(sql`
      INSERT INTO cities (country, name, ascii_name, admin_area, centroid, timezone)
      VALUES ('NG', ${`Spl ${run}`}, ${`Spl ${run}`}, ${`t-spl-${run}`},
              ST_GeogFromText('POINT(3.4 6.5)'), 'Africa/Lagos')
      RETURNING id`);
    cityId = Number(city!.id);
  });
  afterAll(async () => {
    await locked(async () => {
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`spw.${run}.%`}`);
      await db.db.execute(sql`DELETE FROM cities WHERE id = ${cityId}`);
    });
    await db.close();
    await configOwner.close();
  });

  const member = async (
    role = 'CLASSIC',
    options: { city?: boolean; optOut?: boolean; status?: string } = {},
  ) => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, role, is_verified,
                         verified_at)
      VALUES (${`spw.${run}.${n}@example.test`}, 'Synthetic', 'Member',
              ${options.status ?? 'active'}::account_status_t, 10, ${role}::member_role_t, true, now())
      RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id,
                            timezone, spotlight_opt_out)
      VALUES (${row!.id}::uuid, ${`Spw${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${options.city === false ? null : cityId}, 'Africa/Lagos', ${options.optOut ?? false})`);
    return row!.id;
  };
  const turnsOf = async (ids: string[]) =>
    db.db.execute<{
      user_id: string;
      turn_no: number;
      position: number;
      is_priority: boolean;
      city_id: number | null;
      starts_at: string;
      ends_at: string;
      status: string;
    }>(sql`
      SELECT user_id::text AS user_id, turn_no, position, is_priority, city_id,
             to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS starts_at,
             to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') AS ends_at, status
        FROM spotlight_rotations
       WHERE user_id = ANY(${`{${ids.join(',')}}`}::uuid[])
       ORDER BY turn_no, position, user_id`);
  /** A turn written directly, `startMin`/`endMin` minutes from `at`. */
  const turn = async (
    userId: string,
    at: Date,
    startMin: number,
    endMin: number,
    status = 'scheduled',
  ) => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO spotlight_rotations (user_id, week_start, turn_no, city_id, starts_at, ends_at,
                                       status, position)
      VALUES (${userId}::uuid, date_trunc('week', ${at.toISOString()}::timestamptz)::date, 1,
              ${cityId}, ${at.toISOString()}::timestamptz + make_interval(mins => ${startMin}),
              ${at.toISOString()}::timestamptz + make_interval(mins => ${endMin}), ${status}, 1)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const statusOf = async (id: string) => {
    const [row] = await db.db.execute<{ status: string; pushed: boolean }>(sql`
      SELECT status, push_sent_at IS NOT NULL AS pushed FROM spotlight_rotations WHERE id = ${id}::uuid`);
    return row!;
  };

  test(
    'schedule while off: nothing is planned, and the run says why',
    locking(async () => {
      const id = await member();
      const logger = recordingLogger();
      expect(await scheduleSpotlight(db, { logger, now: SUNDAY, onlyUserIds: [id] })).toEqual({
        off: 'peak_window_not_set',
        planned: 0,
      });
      expect(logger.lines.at(-1)).toMatchObject({
        message: 'spotlight is off: nothing planned',
        fields: { reason: 'peak_window_not_set' },
      });
      expect(await turnsOf([id])).toHaveLength(0);
      // The job itself while off.
      const jobLogger = recordingLogger();
      await spotlightSchedule.handle({}, { database: db, logger: jobLogger });
      expect(jobLogger.lines.at(-1)).toMatchObject({
        message: 'spotlight schedule run',
        fields: { planned: 0 },
      });
    }),
    LOCK_WAIT_MS,
  );

  test(
    'schedule: every eligible member a turn in each rotation, Gold first, spread over the local window',
    locking(() =>
      withSpotlightOn(async () => {
        const gold = await member('SUPER');
        const premiumA = await member('CLASSIC');
        const premiumB = await member('CLASSIC');
        const noCity = await member('CLASSIC', { city: false });
        const verifiedFree = await member('ACTIVE');
        const optedOut = await member('CLASSIC', { optOut: true });
        const all = [gold, premiumA, premiumB, noCity, verifiedFree, optedOut];
        const outcome = await scheduleSpotlight(db, {
          logger: recordingLogger(),
          now: SUNDAY,
          onlyUserIds: all,
        });
        // Four eligible members, three rotations of the next week (4, 6 and 8 January).
        expect(outcome).toEqual({ off: null, planned: 12 });
        const turns = await turnsOf(all);
        expect(turns.filter((t) => [verifiedFree, optedOut].includes(t.user_id))).toEqual([]);
        const first = turns.filter((t) => t.turn_no === 1 && t.city_id === cityId);
        // Lagos 19:00 is 18:00 UTC; three members over four 30-minute turns, one each, Gold first.
        expect(first[0]).toMatchObject({
          user_id: gold,
          position: 1,
          is_priority: true,
          starts_at: '2027-01-04T18:00Z',
          ends_at: '2027-01-04T18:30Z',
        });
        expect(first.map((t) => [t.position, t.is_priority, t.starts_at])).toEqual([
          [1, true, '2027-01-04T18:00Z'],
          [2, false, '2027-01-04T18:30Z'],
          [3, false, '2027-01-04T19:00Z'],
        ]);
        expect(
          turns.filter((t) => t.user_id === noCity).map((t) => [t.turn_no, t.city_id, t.starts_at]),
        ).toEqual([
          [1, null, '2027-01-04T18:00Z'],
          [2, null, '2027-01-06T18:00Z'],
          [3, null, '2027-01-08T18:00Z'],
        ]);
        expect(turns.every((t) => t.status === 'scheduled')).toBe(true);
        // A rerun changes nothing; a member who becomes eligible joins after the others.
        expect(
          await scheduleSpotlight(db, { logger: recordingLogger(), now: SUNDAY, onlyUserIds: all }),
        ).toMatchObject({ planned: 0 });
        const late = await member('CLASSIC');
        expect(
          await scheduleSpotlight(db, {
            logger: recordingLogger(),
            now: SUNDAY,
            onlyUserIds: [...all, late],
          }),
        ).toMatchObject({ planned: 3 });
        const lateFirst = (await turnsOf([late])).find((t) => t.turn_no === 1);
        expect(lateFirst).toMatchObject({ position: 4, starts_at: '2027-01-04T19:30Z' });
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'schedule: priority members always take the first positions; a role with fewer turns gets fewer',
    locking(() =>
      withSpotlightOn(async () => {
        const golds = [await member('SUPER'), await member('SUPER')];
        const premiums = [
          await member('CLASSIC'),
          await member('CLASSIC'),
          await member('CLASSIC'),
          await member('CLASSIC'),
        ];
        await scheduleSpotlight(db, {
          logger: recordingLogger(),
          now: SUNDAY,
          onlyUserIds: [...golds, ...premiums],
        });
        const first = (await turnsOf([...golds, ...premiums])).filter((t) => t.turn_no === 1);
        expect(
          first
            .slice(0, 2)
            .map((t) => t.user_id)
            .sort(),
        ).toEqual([...golds].sort());
        expect(first.slice(0, 2).every((t) => t.is_priority)).toBe(true);
        // Five rotations configured with five weekdays: still at most three (the turn_no CHECK).
        await setConfig('spotlight.rotations_per_week', 5);
        await setConfig('spotlight.rotation_weekdays', [1, 2, 3, 4, 5]);
        try {
          const many = await member('CLASSIC');
          await scheduleSpotlight(db, {
            logger: recordingLogger(),
            now: SUNDAY,
            onlyUserIds: [many],
          });
          expect((await turnsOf([many])).map((t) => t.turn_no)).toEqual([1, 2, 3]);
        } finally {
          await setConfig('spotlight.rotations_per_week', 3);
          await setConfig('spotlight.rotation_weekdays', [1, 3, 5]);
        }
        // One turn a week for Premium: only the first rotation.
        await db.db.execute(sql`
          UPDATE role_entitlements SET value = '1'::jsonb
           WHERE role = 'CLASSIC' AND entitlement_key = 'spotlight.turns_per_week'`);
        try {
          const one = await member('CLASSIC');
          await scheduleSpotlight(db, {
            logger: recordingLogger(),
            now: SUNDAY,
            onlyUserIds: [one],
          });
          expect((await turnsOf([one])).map((t) => t.turn_no)).toEqual([1]);
        } finally {
          await db.db.execute(sql`
            UPDATE role_entitlements SET value = '3'::jsonb
             WHERE role = 'CLASSIC' AND entitlement_key = 'spotlight.turns_per_week'`);
        }
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'schedule midweek: a rotation already under way is not planned',
    locking(() =>
      withSpotlightOn(async () => {
        const id = await member('CLASSIC');
        const wednesdayNoon = new Date('2027-01-06T12:00:00Z');
        expect(
          await scheduleSpotlight(db, {
            logger: recordingLogger(),
            now: wednesdayNoon,
            onlyUserIds: [id],
          }),
        ).toMatchObject({ planned: 5 });
        const turns = await turnsOf([id]);
        expect(turns.some((t) => t.starts_at.startsWith('2027-01-04'))).toBe(false);
        expect(turns.some((t) => t.starts_at.startsWith('2027-01-06'))).toBe(true);
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'start: a due turn goes live once, with N09, its counter and the live set',
    locking(() =>
      withSpotlightOn(async () => {
        const id = await member('CLASSIC');
        const now = new Date('2027-01-04T18:05:00Z');
        const due = await turn(id, now, -5, 25);
        const { redis, commands } = recordingRedis();
        const outcome = await startSpotlight(db, {
          logger: recordingLogger(),
          now,
          redis,
          onlyIds: [due],
        });
        expect(outcome).toEqual({ off: null, started: 1, skipped: 0, ended: 0 });
        expect(await statusOf(due)).toEqual({ status: 'live', pushed: true });
        const [after] = await db.db.execute<{ n09: number; count: number }>(sql`
          SELECT (SELECT count(*)::int FROM notifications
                   WHERE template_code = 'N09' AND dedupe_key LIKE ${`spotlight:${due}:%`}) AS n09,
                 (SELECT count FROM usage_counters
                   WHERE user_id = ${id}::uuid AND metric = 'spotlight_turns'
                     AND period_start = DATE '2027-01-04') AS count`);
        expect(after!.n09).toBeGreaterThan(0);
        expect(after!.count).toBe(1);
        const key = `spotlight:live:${cityId}`;
        const endsAt = String(Date.parse('2027-01-04T18:30:00Z') / 1000);
        expect(commands).toEqual([
          ['ZADD', key, endsAt, id],
          ['ZREMRANGEBYSCORE', key, '-inf', String(Date.parse('2027-01-04T18:05:00Z') / 1000)],
          ['EXPIREAT', key, endsAt],
        ]);
        // A second run starts nothing more.
        expect(
          await startSpotlight(db, { logger: recordingLogger(), now, redis, onlyIds: [due] }),
        ).toMatchObject({ started: 0 });
        // The member's second turn of the week counts too.
        const laterNow = new Date('2027-01-06T18:05:00Z');
        const second = await db.db.execute<{ id: string }>(sql`
          INSERT INTO spotlight_rotations (user_id, week_start, turn_no, city_id, starts_at, ends_at,
                                           position)
          VALUES (${id}::uuid, DATE '2027-01-04', 2, ${cityId}, '2027-01-06T18:00:00Z',
                  '2027-01-06T18:30:00Z', 1)
          RETURNING id::text AS id`);
        await startSpotlight(db, {
          logger: recordingLogger(),
          now: laterNow,
          onlyIds: [second[0]!.id],
        });
        const [twice] = await db.db.execute<{ count: number }>(sql`
          SELECT count FROM usage_counters
           WHERE user_id = ${id}::uuid AND metric = 'spotlight_turns' AND period_start = DATE '2027-01-04'`);
        expect(twice!.count).toBe(2);
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'start: an ineligible member is skipped, a cancelled turn stays cancelled, a missed one is skipped',
    locking(() =>
      withSpotlightOn(async () => {
        const now = new Date('2027-01-04T18:05:00Z');
        const optedOut = await turn(await member('CLASSIC', { optOut: true }), now, -5, 25);
        const cancelled = await turn(await member('CLASSIC'), now, -5, 25, 'cancelled');
        const missed = await turn(await member('CLASSIC'), now, -60, -30);
        const later = await turn(await member('CLASSIC'), now, 10, 40);
        const outcome = await startSpotlight(db, {
          logger: recordingLogger(),
          now,
          onlyIds: [optedOut, cancelled, missed, later],
        });
        expect(outcome).toEqual({ off: null, started: 0, skipped: 2, ended: 0 });
        // Not due yet: still scheduled.
        expect((await statusOf(later)).status).toBe('scheduled');
        expect((await statusOf(optedOut)).status).toBe('skipped');
        expect((await statusOf(cancelled)).status).toBe('cancelled');
        expect((await statusOf(missed)).status).toBe('skipped');
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'start while off: nothing starts, but a live turn past its end is closed and leaves the live set',
    locking(async () => {
      const now = new Date('2027-01-04T18:35:00Z');
      const id = await member('CLASSIC');
      const ended = await turn(id, now, -35, -5, 'live');
      const due = await turn(await member('CLASSIC'), now, -5, 25);
      const { redis, commands } = recordingRedis();
      const logger = recordingLogger();
      expect(await startSpotlight(db, { logger, now, redis, onlyIds: [ended, due] })).toEqual({
        off: 'peak_window_not_set',
        started: 0,
        skipped: 0,
        ended: 1,
      });
      expect(logger.lines.some((l) => l.message === 'spotlight is off: no turn started')).toBe(
        true,
      );
      expect((await statusOf(ended)).status).toBe('done');
      expect((await statusOf(due)).status).toBe('scheduled');
      const key = `spotlight:live:${cityId}`;
      expect(commands.slice(0, 2)).toEqual([
        ['ZREM', key, id],
        ['ZREMRANGEBYSCORE', key, '-inf', String(Date.parse('2027-01-04T18:35:00Z') / 1000)],
      ]);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a Redis failure is logged; the turn still goes live in the database',
    locking(() =>
      withSpotlightOn(async () => {
        const now = new Date('2027-01-04T18:05:00Z');
        const due = await turn(await member('CLASSIC'), now, -5, 25);
        const logger = recordingLogger();
        const { redis } = recordingRedis(true);
        expect(await startSpotlight(db, { logger, now, redis, onlyIds: [due] })).toMatchObject({
          started: 1,
        });
        expect((await statusOf(due)).status).toBe('live');
        expect(logger.lines.some((l) => l.message === 'spotlight live set not updated')).toBe(true);
      }),
    ),
    LOCK_WAIT_MS,
  );

  test(
    'the job: one run with its own connection, closed after',
    locking(async () => {
      const { redis, closed } = recordingRedis();
      const logger = recordingLogger();
      // `onlyIds: []` touches no turn of the shared database.
      await createSpotlightStart({ redis: () => redis, run: { onlyIds: [] } }).handle(
        {},
        { database: db, logger },
      );
      expect(logger.lines.at(-1)).toMatchObject({
        message: 'spotlight start run',
        fields: { started: 0, ended: 0 },
      });
      expect(closed()).toBe(1);
    }),
    LOCK_WAIT_MS,
  );

  test('the live-set connection comes from REDIS_URL, or there is none', () => {
    expect(spotlightRedisFromEnv({})).toBeNull();
    expect(spotlightRedisFromEnv({ REDIS_URL: '  ' })).toBeNull();
    const fake = recordingRedis().redis;
    const urls: string[] = [];
    expect(
      spotlightRedisFromEnv({ REDIS_URL: 'redis://example.invalid:6379' }, (url) => {
        urls.push(url);
        return fake;
      }),
    ).toBe(fake);
    expect(urls).toEqual(['redis://example.invalid:6379']);
    // The default connection is Bun's client, which connects on first use.
    const real = spotlightRedisFromEnv({ REDIS_URL: 'redis://127.0.0.1:1' });
    expect(real).not.toBeNull();
    real!.close();
  });
});
