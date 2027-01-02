import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0382_checkin_coarse_location.sql (P-1431, TRX-1206; GAP-MOD13-03; MOD-13 rule
// 11) with roles.sql: set_checkin_coarse_location() snaps the point in the database, writes the
// actor's own check-in for the meet-up only, one value replaced by the next, refuses once the
// check-in is answered ok, clears on NULL, and keeps the 0007 actor guard. Each case runs in an owner
// transaction that is rolled back; every call is the member API's role with app.user_id set to
// the actor, inside a savepoint, and gives its value or its error as "SQLSTATE message".

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;
const HOUR = 3_600_000;

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One call as the member API with `member` set: its first column, or "SQLSTATE message". */
const as = async (tx: Tx, member: string | null, query: string, params: unknown[] = []) => {
  await tx`SAVEPOINT c`;
  try {
    await tx`SELECT set_config('app.user_id', ${member ?? ''}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const rows = await tx.unsafe(query, params as never[]);
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT c`;
    const first = rows[0] as Record<string, unknown> | undefined;
    return first ? Object.values(first)[0] : undefined;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
};

const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

/** A and B with an open conversation, a venue, and an accepted date: a check-in for each. */
const acceptedDate = async (tx: Tx) => {
  const person = async (name: string) => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`cl.${run}.${n}@example.test`}, ${name}, 'NG', true, now())
      RETURNING id::text AS id`;
    return row!.id;
  };
  const A = await person('Ada');
  const B = await person('Bola');
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [low, high] = A < B ? [A, B] : [B, A];
  const [chat] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
  await tx`
    INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
    VALUES (${chat!.id}, ${A}, true, now()), (${chat!.id}, ${B}, true, now())`;
  const meetup = (await as(
    tx,
    A,
    `SELECT create_meetup($1::uuid, 'date'::meetup_kind_t, 'Coffee', NULL, $2::uuid,
       $3::timestamptz, NULL, $4::uuid, NULL, NULL, NULL, true, NULL)::text`,
    [A, venue!.id, inHours(24), chat!.id],
  )) as string;
  await as(
    tx,
    B,
    `SELECT o_rsvp_status::text FROM respond_meetup($1::uuid, $2::uuid, 'going'::rsvp_status_t, true)`,
    [B, meetup],
  );
  return { A, B, meetup };
};

const SET = 'SELECT set_checkin_coarse_location($1::uuid, $2::uuid, $3, $4)';
const set = (tx: Tx, actor: string, meetup: string, lat: number | null, lng: number | null) =>
  as(tx, actor, SET, [actor, meetup, lat, lng]);
const stored = async (tx: Tx, user: string, meetup: string) => {
  const [row] = await tx<{ lat: number | null; lng: number | null; status: string }[]>`
    SELECT ST_Y(last_coarse_location::geometry) AS lat, ST_X(last_coarse_location::geometry) AS lng,
           status::text AS status
      FROM safety_checkins WHERE user_id = ${user}::uuid AND meetup_id = ${meetup}::uuid`;
  return row!;
};

describe.skipIf(!ready)('migration 0382: set_checkin_coarse_location', () => {
  test('rule 11: a precise point is stored snapped to the 0.01-degree grid, on the actor’s own check-in only', async () => {
    const out = await rolledBack(async (tx) => {
      const w = await acceptedDate(tx);
      const written = await set(tx, w.A, w.meetup, 6.432187, 3.421946);
      return { written, a: await stored(tx, w.A, w.meetup), b: await stored(tx, w.B, w.meetup) };
    });
    expect(out.written).toBe(true);
    expect(out.a.lat).toBeCloseTo(6.43, 10);
    expect(out.a.lng).toBeCloseTo(3.42, 10);
    expect(out.b.lat).toBeNull();
  });

  test('one value: a later point replaces the earlier one', async () => {
    const out = await rolledBack(async (tx) => {
      const w = await acceptedDate(tx);
      await set(tx, w.A, w.meetup, 6.432187, 3.421946);
      await set(tx, w.A, w.meetup, 6.51, 3.37);
      const [count] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM safety_checkins
         WHERE user_id = ${w.A}::uuid AND last_coarse_location IS NOT NULL`;
      return { a: await stored(tx, w.A, w.meetup), count: count!.n };
    });
    expect(out.a.lat).toBeCloseTo(6.51, 10);
    expect(out.a.lng).toBeCloseTo(3.37, 10);
    expect(out.count).toBe(1);
  });

  test('rule 11: refused once answered ok; NULL clears it', async () => {
    const out = await rolledBack(async (tx) => {
      const w = await acceptedDate(tx);
      await set(tx, w.A, w.meetup, 6.43, 3.42);
      // The answer needs the check-in due: move it to now, as the worker would have.
      await tx`UPDATE safety_checkins
                  SET due_at = now() - interval '1 minute',
                      respond_by = now() - interval '1 minute' + checkin_response_window(),
                      status = 'due'
                WHERE user_id = ${w.A}::uuid AND meetup_id = ${w.meetup}::uuid`;
      const answered = await as(tx, w.A, 'SELECT answer_checkin($1::uuid, $2::uuid, $3)::text', [
        w.A,
        w.meetup,
        'ok',
      ]);
      const refused = await set(tx, w.A, w.meetup, 6.5, 3.5);
      const cleared = await set(tx, w.A, w.meetup, null, null);
      return { answered, refused, cleared, a: await stored(tx, w.A, w.meetup) };
    });
    expect(typeof out.answered).toBe('string');
    expect(String(out.answered)).not.toMatch(/^[0-9A-Z]{5} /);
    expect(out.refused).toBe('55000 not open');
    expect(out.cleared).toBe(true);
    expect(out.a).toMatchObject({ status: 'ok', lat: null, lng: null });
  });

  test('the 0007 actor guard: another member’s id is refused, and no check-in is false', async () => {
    const out = await rolledBack(async (tx) => {
      const w = await acceptedDate(tx);
      const other = await as(tx, w.A, SET, [w.B, w.meetup, 6.43, 3.42]);
      const none = await set(tx, w.A, crypto.randomUUID(), 6.43, 3.42);
      const half = await set(tx, w.A, w.meetup, 6.43, null);
      const wild = await set(tx, w.A, w.meetup, 91, 3.42);
      return { other, none, half, wild, b: await stored(tx, w.B, w.meetup) };
    });
    expect(out.other).toBe('42501 actor mismatch');
    expect(out.none).toBe(false);
    expect(out.half).toBe('22023 latitude and longitude go together');
    expect(out.wild).toBe('22023 not a point');
    expect(out.b.lat).toBeNull();
  });

  test('the member API cannot write the column itself: nothing is written', async () => {
    const out = await rolledBack(async (tx) => {
      const w = await acceptedDate(tx);
      const answer = await as(
        tx,
        w.A,
        `UPDATE safety_checkins SET last_coarse_location = 'SRID=4326;POINT(3.4219 6.4281)'
          WHERE user_id = $1::uuid RETURNING id`,
        [w.A],
      );
      return { answer, a: await stored(tx, w.A, w.meetup) };
    });
    // Refused by the grant, or matched by no policy: either way no row changes.
    expect(out.answer === undefined || /^42501 /.test(String(out.answer))).toBe(true);
    expect(out.a.lat).toBeNull();
  });
});
