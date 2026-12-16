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
import type { MemberEvents, MemberFrame } from '../realtime/member-events';
import { createIntroExpire, expireIntros } from './intro-expire';

// intro.expire as app_worker (MOD-08-WRK-01; P-0440; TRX-242; GAP-MOD08-05, GAP-MOD08-20) with a
// controlled clock. Runs are limited to this file's sessions (the database is shared in CI).

const run = crypto.randomUUID().slice(0, 8);
/** The test clock; the fixtures are placed around it. */
const NOW = new Date('2027-02-01T12:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

/** A publisher double recording every frame; `fail` makes every publish count as failed. */
const recordingEvents = (fail = false) => {
  const frames: MemberFrame[] = [];
  let closed = 0;
  const events: MemberEvents = {
    publish: (batch) => {
      frames.push(...batch);
      return Promise.resolve(fail ? batch.length : 0);
    },
    close: () => {
      closed += 1;
    },
  };
  return { events, frames, closed: () => closed };
};

describe.skipIf(!databaseTestsReady)('intro expiry job', () => {
  let db: Database;
  /** Config is changed as the owner: the worker only reads it (migration 0095). */
  let configOwner: Database;
  let n = 0;

  beforeAll(() => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    configOwner = createDatabase({
      url: migrationUrl ?? '',
      surface: 'worker',
      appEnv: 'local',
      max: 1,
    });
  });
  afterAll(async () => {
    await locked(async () => {
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`mxw.${run}.%`}`);
    });
    await db.close();
    await configOwner.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`mxw.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  /**
   * A pair, its match and its intro: `waiting` expiring at `expiresIn` minutes, `live` ending at
   * `endsIn`, or `ended` with `decide_by` at `decideIn`.
   */
  const intro = async (
    status: 'waiting' | 'live' | 'ended',
    times: {
      expiresIn?: number;
      endsIn?: number;
      decideIn?: number | null;
      untimed?: boolean;
    } = {},
  ) => {
    const [a, b] = [await user(), await user()].sort();
    const [match] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
      VALUES (${a}::uuid, ${b}::uuid, 'match', ${at(times.expiresIn ?? 60)}::timestamptz)
      RETURNING id::text AS id`);
    const started = status !== 'waiting';
    const endsAt = at(times.endsIn ?? -1);
    const startedAt = new Date(Date.parse(endsAt) - 60_000).toISOString();
    const [session] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO intro_sessions (match_id, user_a, user_b, status, expires_at, a_opened_at,
                                  b_opened_at, started_at, ends_at, untimed, decide_by)
      VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid, ${status}::intro_status_t,
              ${at(times.expiresIn ?? 60)}::timestamptz,
              ${started ? startedAt : null}::timestamptz, ${started ? startedAt : null}::timestamptz,
              ${started ? startedAt : null}::timestamptz,
              ${started && !times.untimed ? endsAt : null}::timestamptz, ${times.untimed ?? false},
              ${times.decideIn === undefined || times.decideIn === null ? null : at(times.decideIn)}::timestamptz)
      RETURNING id::text AS id`);
    return { a: a!, b: b!, matchId: match!.id, sessionId: session!.id };
  };
  const sessionState = async (id: string) => {
    const [row] = await db.db.execute<{
      status: string;
      outcome: string | null;
      match: string;
      decide_by: string | null;
    }>(sql`
      SELECT s.status::text AS status, s.outcome, m.status::text AS match,
             to_char(s.decide_by AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decide_by
        FROM intro_sessions s JOIN matches m ON m.id = s.match_id WHERE s.id = ${id}::uuid`);
    return row!;
  };
  test('time up: a live, timed intro past its end is ended, decide_by set, both told intro.ended', async () => {
    const live = await intro('live', { endsIn: -1 });
    const running = await intro('live', { endsIn: 1 });
    const untimed = await intro('live', { untimed: true });
    const { events, frames } = recordingEvents();
    const outcome = await expireIntros(db, {
      logger: recordingLogger(),
      now: NOW,
      events,
      onlyIds: [live.sessionId, running.sessionId, untimed.sessionId],
    });
    expect(outcome).toEqual({ ended: 1, expired: 0, lapsed: 0, announced: 0 });
    // decide_by = ends_at + intro.decision_window_hours (24).
    expect(await sessionState(live.sessionId)).toEqual({
      status: 'ended',
      outcome: null,
      match: 'active',
      decide_by: new Date(NOW.getTime() - 60_000 + 24 * 3_600_000).toISOString(),
    });
    expect((await sessionState(running.sessionId)).status).toBe('live');
    expect((await sessionState(untimed.sessionId)).status).toBe('live');
    expect(frames).toEqual(
      [live.a, live.b].map((userId) => ({
        userId,
        type: 'intro.ended',
        data: {
          intro_session_id: live.sessionId,
          match_id: live.matchId,
          ended_at: at(-1).replace(/\.\d{3}Z$/, '.000Z'),
          decide_by: new Date(NOW.getTime() - 60_000 + 24 * 3_600_000).toISOString(),
        },
      })),
    );
  });

  test('a waiting intro past its start window expires; one still inside it does not', async () => {
    const late = await intro('waiting', { expiresIn: -1 });
    const early = await intro('waiting', { expiresIn: 1 });
    const { events, frames } = recordingEvents();
    expect(
      await expireIntros(db, {
        logger: recordingLogger(),
        now: NOW,
        events,
        onlyIds: [late.sessionId, early.sessionId],
      }),
    ).toEqual({ ended: 0, expired: 1, lapsed: 0, announced: 0 });
    expect(await sessionState(late.sessionId)).toMatchObject({
      status: 'expired',
      outcome: 'expired',
      match: 'intro_expired',
    });
    expect((await sessionState(early.sessionId)).status).toBe('waiting');
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual(
      [late.a, late.b].map((userId) => [
        userId,
        'intro.decided',
        { intro_session_id: late.sessionId, match_id: late.matchId, outcome: 'expired' },
      ]),
    );
  });

  test('GAP-MOD08-05: an ended intro past decide_by expires; one still deciding does not', async () => {
    const lapsed = await intro('ended', { decideIn: -1 });
    const deciding = await intro('ended', { decideIn: 60 });
    const noDeadline = await intro('ended', { decideIn: null });
    expect(
      await expireIntros(db, {
        logger: recordingLogger(),
        now: NOW,
        onlyIds: [lapsed.sessionId, deciding.sessionId, noDeadline.sessionId],
      }),
    ).toEqual({ ended: 0, expired: 0, lapsed: 1, announced: 0 });
    expect(await sessionState(lapsed.sessionId)).toMatchObject({
      status: 'expired',
      outcome: 'expired',
      match: 'intro_expired',
    });
    expect((await sessionState(deciding.sessionId)).status).toBe('ended');
    expect((await sessionState(noDeadline.sessionId)).status).toBe('ended');
  });

  test(
    'decide_by follows intro.decision_window_hours; an unusable value falls back to 24',
    locking(async () => {
      const setHours = (value: unknown) =>
        configOwner.db.execute(sql`
          UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb
           WHERE key = 'intro.decision_window_hours'`);
      try {
        await setHours(48);
        const longer = await intro('live', { endsIn: -1 });
        await expireIntros(db, {
          logger: recordingLogger(),
          now: NOW,
          onlyIds: [longer.sessionId],
        });
        expect((await sessionState(longer.sessionId)).decide_by).toBe(
          new Date(NOW.getTime() - 60_000 + 48 * 3_600_000).toISOString(),
        );
        await setHours(0);
        const fallback = await intro('live', { endsIn: -1 });
        await expireIntros(db, {
          logger: recordingLogger(),
          now: NOW,
          onlyIds: [fallback.sessionId],
        });
        expect((await sessionState(fallback.sessionId)).decide_by).toBe(
          new Date(NOW.getTime() - 60_000 + 24 * 3_600_000).toISOString(),
        );
      } finally {
        await setHours(24);
      }
    }),
    LOCK_WAIT_MS,
  );

  test('more sessions than one batch: every batch runs', async () => {
    const sessions = [
      await intro('waiting', { expiresIn: -1 }),
      await intro('waiting', { expiresIn: -1 }),
      await intro('waiting', { expiresIn: -1 }),
    ];
    expect(
      await expireIntros(db, {
        logger: recordingLogger(),
        now: NOW,
        batchSize: 2,
        onlyIds: sessions.map((s) => s.sessionId),
      }),
    ).toMatchObject({ expired: 3 });
  });

  test('a second run changes nothing; a failed publish is logged, the rows stay written', async () => {
    const late = await intro('waiting', { expiresIn: -1 });
    const logger = recordingLogger();
    const { events } = recordingEvents(true);
    expect(
      await expireIntros(db, { logger, now: NOW, events, onlyIds: [late.sessionId] }),
    ).toMatchObject({ expired: 1 });
    expect(logger.lines.some((l) => l.message === 'intro frames not published')).toBe(true);
    expect((await sessionState(late.sessionId)).status).toBe('expired');
    expect(
      await expireIntros(db, { logger: recordingLogger(), now: NOW, onlyIds: [late.sessionId] }),
    ).toEqual({ ended: 0, expired: 0, lapsed: 0, announced: 0 });
  });

  test('TRX-256: an intro expired elsewhere (unmatch, a block) is announced to both, once', async () => {
    const byUnmatch = await intro('waiting');
    const announced = await intro('waiting');
    // What 0081's unmatch() and block trigger write: expired, with no announcement yet.
    await db.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired'
       WHERE id = ${byUnmatch.sessionId}::uuid`);
    await db.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired', decided_announced_at = now()
       WHERE id = ${announced.sessionId}::uuid`);
    const ids = [byUnmatch.sessionId, announced.sessionId];
    const { events, frames } = recordingEvents();
    expect(
      await expireIntros(db, { logger: recordingLogger(), now: NOW, events, onlyIds: ids }),
    ).toEqual({
      ended: 0,
      expired: 0,
      lapsed: 0,
      announced: 1,
    });
    // The same frame as a timeout, to both members.
    expect(frames.map((f) => [f.userId, f.type, f.data])).toEqual(
      [byUnmatch.a, byUnmatch.b].map((userId) => [
        userId,
        'intro.decided',
        { intro_session_id: byUnmatch.sessionId, match_id: byUnmatch.matchId, outcome: 'expired' },
      ]),
    );
    const [row] = await db.db.execute<{ announced: boolean }>(sql`
      SELECT decided_announced_at IS NOT NULL AS announced FROM intro_sessions
       WHERE id = ${byUnmatch.sessionId}::uuid`);
    expect(row!.announced).toBe(true);
    expect(
      (await expireIntros(db, { logger: recordingLogger(), now: NOW, onlyIds: ids })).announced,
    ).toBe(0);
  });

  test('TRX-256: an intro this job expires is announced in the same write, never twice', async () => {
    const late = await intro('waiting', { expiresIn: -1 });
    const { events, frames } = recordingEvents();
    expect(
      await expireIntros(db, {
        logger: recordingLogger(),
        now: NOW,
        events,
        onlyIds: [late.sessionId],
      }),
    ).toEqual({ ended: 0, expired: 1, lapsed: 0, announced: 0 });
    expect(frames).toHaveLength(2);
    const [row] = await db.db.execute<{ announced: boolean }>(sql`
      SELECT decided_announced_at IS NOT NULL AS announced FROM intro_sessions
       WHERE id = ${late.sessionId}::uuid`);
    expect(row!.announced).toBe(true);
  });

  test('more announcements than one batch: every batch runs', async () => {
    const sessions = [await intro('waiting'), await intro('waiting'), await intro('waiting')];
    const ids = sessions.map((s) => s.sessionId);
    await db.db.execute(sql`
      UPDATE intro_sessions SET status = 'expired', outcome = 'expired'
       WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`);
    expect(
      await expireIntros(db, { logger: recordingLogger(), now: NOW, batchSize: 2, onlyIds: ids }),
    ).toMatchObject({ announced: 3 });
  });

  test('the job: one run with its own connection, closed after', async () => {
    const intros = recordingEvents();
    const introLogger = recordingLogger();
    await createIntroExpire({ events: () => intros.events, run: { onlyIds: [] } }).handle(
      {},
      { database: db, logger: introLogger },
    );
    expect(introLogger.lines.at(-1)).toMatchObject({ message: 'intro expiry run' });
    expect(intros.closed()).toBe(1);
  });
});
