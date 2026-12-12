import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import {
  postgresSpotlightAdmin,
  postgresSpotlightMember,
} from './infrastructure/postgres-spotlight';

// MOD-07-API-08 (P-0434) on PostgreSQL: the member's turn (live first, else the next scheduled),
// the paid check from `role_entitlements`, the opt-out write, Spotlight off by the seed (no peak
// window yet, GAP-MOD07-05); the admin list's order, the scope targets, and the audited change
// that only moves a `scheduled` turn. The change runs under a system audit context, so no admin
// row is left behind; the route builds the admin's own.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
const WEEK = '2026-12-14';

describe.skipIf(!memberUrl || !adminUrl)('Spotlight on PostgreSQL (MOD-07-API-08)', () => {
  let database: Database;
  let admin: Database;
  const members: string[] = [];
  const cities: number[] = [];

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        admin.db.transaction(async (tx) => {
          if (members.length > 0) await tx.execute(sql`DELETE FROM users WHERE id IN ${members}`);
          if (cities.length > 0) await tx.execute(sql`DELETE FROM cities WHERE id IN ${cities}`);
        }),
      adminUrl!,
    );
    await database.close();
    await admin.close();
  });

  let n = 0;
  const newMember = async (role = 'CLASSIC', country = 'NG') => {
    n += 1;
    const verified = role !== 'BASIC';
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`spot.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, ${country},
              ${role}::member_role_t, ${verified}, ${verified ? sql`now()` : null})
      RETURNING id::text AS id`);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Sp${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    members.push(row!.id);
    return row!.id;
  };
  const newCity = async (country = 'NG') => {
    const [row] = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone)
      VALUES (${country}, ${`Spot ${run}`}, ${`spot-${run}-${cities.length}`},
              ST_SetSRID(ST_MakePoint(3.4, 6.5), 4326)::geography, 'Africa/Lagos')
      RETURNING id`);
    cities.push(Number(row!.id));
    return Number(row!.id);
  };
  const newTurn = async (
    userId: string,
    options: {
      turnNo?: number;
      status?: string;
      startsIn?: string;
      city?: number | null;
      position?: number;
    } = {},
  ) => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO spotlight_rotations (user_id, week_start, turn_no, city_id, starts_at, ends_at, status, position, is_priority)
      VALUES (${userId}::uuid, ${WEEK}::date, ${options.turnNo ?? 1}, ${options.city ?? null},
              now() + ${options.startsIn ?? '1 day'}::interval,
              now() + ${options.startsIn ?? '1 day'}::interval + interval '30 minutes',
              ${options.status ?? 'scheduled'}, ${options.position ?? 1}, false)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const statusOf = async (id: string) =>
    (
      await admin.db.execute<{ status: string }>(
        sql`SELECT status FROM spotlight_rotations WHERE id = ${id}::uuid`,
      )
    )[0]?.status;
  const SYSTEM = { actorKind: 'system' as const, reason: 'Member asked to pause' };

  test('member: the live turn before a scheduled one; else the next scheduled; past ones never', async () => {
    const store = postgresSpotlightMember(database);
    const member = await newMember();
    expect(await store.turn(member)).toBeNull();
    await newTurn(member, { turnNo: 1, status: 'scheduled', startsIn: '-2 hours' });
    expect(await store.turn(member)).toBeNull();
    const next = await newTurn(member, { turnNo: 3, startsIn: '2 days' });
    const soon = await newTurn(member, { turnNo: 2, startsIn: '1 day' });
    expect((await store.turn(member))?.id).toBe(soon);
    await admin.db.execute(
      sql`UPDATE spotlight_rotations SET status = 'live' WHERE id = ${next}::uuid`,
    );
    expect(await store.turn(member)).toMatchObject({
      id: next,
      status: 'live',
      impressions: 0,
      likes_received: 0,
      somewhats_received: 0,
    });
  });

  test('member: turns a week from the role (Premium 3, Free 0); the opt-out is written', async () => {
    const store = postgresSpotlightMember(database);
    const premium = await newMember('CLASSIC');
    const free = await newMember('BASIC');
    expect(await store.member(premium)).toEqual({
      turnsPerWeek: 3,
      isVerified: true,
      optOut: false,
    });
    expect(await store.member(free)).toEqual({ turnsPerWeek: 0, isVerified: false, optOut: false });
    await store.setOptOut(premium, true);
    expect(await store.member(premium)).toMatchObject({ optOut: true });
    expect(await store.member(crypto.randomUUID())).toBeNull();
  });

  test('member: Spotlight is off until the owner sets the peak window (GAP-MOD07-05)', async () => {
    const member = await newMember();
    expect(await postgresSpotlightMember(database).off(member)).not.toBeNull();
  });

  test('admin: a city’s week in rotation and position order; scope targets by city, else the member’s country', async () => {
    const store = postgresSpotlightAdmin(admin);
    const city = await newCity('NG');
    const [a, b, c] = [await newMember(), await newMember(), await newMember('CLASSIC', 'GH')];
    const second = await newTurn(a, { turnNo: 2, city, position: 1 });
    const firstB = await newTurn(b, { turnNo: 1, city, position: 2 });
    const firstA = await newTurn(a, { turnNo: 1, city, position: 1 });
    const cityless = await newTurn(c, { turnNo: 1, city: null });
    expect((await store.list(WEEK, city)).map((turn) => turn.id)).toEqual([firstA, firstB, second]);
    expect((await store.list(WEEK, city))[0]).toMatchObject({
      user_id: a,
      city_id: city,
      week_start: WEEK,
      turn_no: 1,
      position: 1,
      is_priority: false,
      status: 'scheduled',
    });
    expect(await store.city(city)).toEqual({ country: 'NG', city: String(city) });
    expect(await store.city(-1)).toBeNull();
    expect(await store.turn(firstA)).toEqual({ country: 'NG', city: String(city) });
    expect(await store.turn(cityless)).toEqual({ country: 'GH', city: null });
    expect(await store.turn(crypto.randomUUID())).toBeNull();
  });

  test('admin: skip and cancel move a scheduled turn with one audit row; a live turn is refused, unchanged', async () => {
    const store = postgresSpotlightAdmin(admin);
    const member = await newMember();
    const one = await newTurn(member, { turnNo: 1 });
    const two = await newTurn(member, { turnNo: 2 });
    const live = await newTurn(member, { turnNo: 3, status: 'live', startsIn: '-5 minutes' });
    expect(await store.change(SYSTEM, one, 'skip')).toMatchObject({
      ok: true,
      turn: { status: 'skipped' },
    });
    expect(await store.change(SYSTEM, two, 'cancel')).toMatchObject({
      ok: true,
      turn: { status: 'cancelled' },
    });
    const rows = await admin.db.execute<{ action: string; target_id: string; reason: string }>(sql`
      SELECT action, target_id, reason FROM admin_audit_log
       WHERE target_type = 'spotlight_rotation' AND target_id IN (${one}, ${two}, ${live})
       ORDER BY action`);
    expect([...rows]).toEqual([
      { action: 'spotlight.turn.cancel', target_id: two, reason: 'Member asked to pause' },
      { action: 'spotlight.turn.skip', target_id: one, reason: 'Member asked to pause' },
    ]);
    expect(await store.change(SYSTEM, live, 'cancel')).toEqual({
      ok: false,
      code: 'illegal_state',
    });
    expect(await store.change(SYSTEM, one, 'cancel')).toEqual({ ok: false, code: 'illegal_state' });
    expect(await statusOf(live)).toBe('live');
    expect(await statusOf(one)).toBe('skipped');
    expect(await store.change(SYSTEM, crypto.randomUUID(), 'skip')).toEqual({
      ok: false,
      code: 'not_found',
    });
  });
});
