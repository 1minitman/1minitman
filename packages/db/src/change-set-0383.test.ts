import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0383_profile_pause.sql (P-1441, TRX-1216; GAP-MOD16-71) with roles.sql: the
// member's own pause, separate from is_hidden. set_profile_pause() keeps the first paused_at, clears
// it on resume and never touches is_hidden; while paused, discovery_candidates(), deck_recheck() and
// dealbreaker_match_count() leave the member out, and send_direct_spec() refuses them as a target
// and as a sender. Members are written as the worker (BYPASSRLS) at a random spot in the Southern
// Ocean, as 0301's proof does, so no other run's members are near; member calls are rolled back.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
const rolledBack = async <T>(sql: postgres.Sql, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await sql
    .begin(async (tx) => {
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** One member API transaction with the member context set; always rolled back. */
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> =>
  rolledBack(api, async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    return run(tx);
  });

/** 'ok', or the SQLSTATE and message it was refused with; in a savepoint, so the tx goes on. */
const refusal = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return `${code} ${message}`;
  }
};

const nickname = () =>
  `Pause ${randomUUID()
    .replaceAll('-', '')
    .slice(0, 8)
    .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}`;

const LAT = -55 - Math.random() * 5;
const LON = -170 + Math.random() * 340;

/** An active member with a profile at the spot. */
const person = async (p: { gender?: 'man' | 'woman'; interestedIn?: 'men' | 'women' } = {}) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status, last_active_at)
    VALUES (${`p1441-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
    RETURNING id::text AS id`;
  const id = row!.id;
  made.push(id);
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location,
                          country)
    VALUES (${id}, ${nickname()}, current_date - interval '30 years 10 days',
            ${p.gender ?? 'man'}::gender_t, ${p.interestedIn ?? 'women'}::interest_t,
            'long_term'::intention_t, ${`SRID=4326;POINT(${LON} ${LAT})`}::geography, 'NG')`;
  return id;
};

/** The member's own pause, as the member API calls it (committed). */
const pause = async (memberId: string, paused: boolean) => {
  await api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    await tx`SELECT set_profile_pause(${memberId}::uuid, ${paused})`;
  });
};
const state = async (memberId: string) => {
  const [row] = await owner<{ paused_at: Date | null; is_hidden: boolean }[]>`
    SELECT paused_at, is_hidden FROM profiles WHERE user_id = ${memberId}::uuid`;
  return row!;
};

afterAll(async () => {
  if (ready && made.length > 0) {
    await withSharedTablesLock(async () => {
      await worker`DELETE FROM conversations WHERE user_a = ANY(${made}) OR user_b = ANY(${made})`;
      await worker`DELETE FROM users WHERE id = ANY(${made})`;
    });
  }
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 120_000);

describe.skipIf(!ready)('0383 · profile pause (P-1441)', () => {
  let viewer: string;

  beforeAll(async () => {
    if (!ready) return;
    viewer = await person({ gender: 'woman', interestedIn: 'men' });
    await worker`
      INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                       intentions, active_this_week)
      VALUES (${viewer}, 'men'::interest_t, 18, 99, 5, '{long_term}'::intention_t[], false)`;
  });

  const deck = () =>
    asMember(viewer, (tx) =>
      tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM discovery_candidates(${viewer}, 'for_you', 50, false)`.then(
        (rows) => rows.map((r) => r.user_id),
      ),
    );

  test('set_profile_pause: the first paused_at is kept, resume clears it, is_hidden is never touched; the actor guard; no profile', async () => {
    const member = await person();
    await pause(member, true);
    const first = (await state(member)).paused_at;
    expect(first).not.toBeNull();
    await pause(member, true);
    expect((await state(member)).paused_at?.getTime()).toBe(first!.getTime());
    await pause(member, false);
    expect(await state(member)).toEqual({ paused_at: null, is_hidden: false });

    // Hidden by an admin or a sanction: a resume never un-hides.
    await worker`UPDATE profiles SET is_hidden = true WHERE user_id = ${member}`;
    await pause(member, true);
    await pause(member, false);
    expect((await state(member)).is_hidden).toBe(true);

    const other = await person();
    expect(
      await asMember(member, (tx) =>
        refusal(tx, (inner) => inner`SELECT set_profile_pause(${other}::uuid, true)`),
      ),
    ).toBe('42501 actor mismatch');
    const noProfile = randomUUID();
    expect(
      await asMember(noProfile, (tx) =>
        refusal(tx, (inner) => inner`SELECT set_profile_pause(${noProfile}::uuid, true)`),
      ),
    ).toMatch(/^(P0002 no profile|42501 )/);
    // The member API cannot write the column itself.
    expect(
      await asMember(member, (tx) =>
        refusal(
          tx,
          (inner) => inner`UPDATE profiles SET paused_at = NULL WHERE user_id = ${member}::uuid`,
        ),
      ),
    ).toMatch(/^42501 /);
  });

  test('others do not find a paused member: the deck, its recheck and the deal-breaker count; resumed, they are back', async () => {
    const shown = await person();
    const paused = await person();
    await pause(paused, true);
    const ids = await deck();
    expect(ids).toContain(shown);
    expect(ids).not.toContain(paused);
    const rechecked = await asMember(viewer, (tx) =>
      tx<{ id: string }[]>`
        SELECT r::text AS id FROM deck_recheck(${viewer}, 'for_you',
                                               ${`{${shown},${paused}}`}::uuid[], false) r`.then(
        (rows) => rows.map((r) => r.id),
      ),
    );
    expect(rechecked).toEqual([shown]);
    const counted = await asMember(viewer, (tx) =>
      tx<{ n: number }[]>`
        SELECT dealbreaker_match_count(${viewer}, ${`{${shown},${paused}}`}::uuid[]) AS n`.then(
        (rows) => rows[0]!.n,
      ),
    );
    expect(counted).toBe(1);
    await pause(paused, false);
    expect(await deck()).toContain(paused);
  });

  test('send_direct_spec: a paused target reads as a hidden one, and a paused sender starts nothing', async () => {
    const sender = await person();
    const target = await person({ gender: 'woman', interestedIn: 'men' });
    const send = (from: string, to: string) =>
      asMember(from, (tx) =>
        refusal(
          tx,
          (inner) => inner`
            SELECT * FROM send_direct_spec(${from}, ${to}, 'Hello there', NULL, NULL, false,
                                           NULL, NULL, 14)`,
        ),
      );
    expect(await send(sender, target)).toBe('ok');
    await pause(target, true);
    expect(await send(sender, target)).toBe('P0002 unreachable');
    await pause(target, false);
    await pause(sender, true);
    expect(await send(sender, target)).toBe('55000 profile paused');
  });
});
