import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { seedDeckPool, type DeckPool } from './test-fixtures-deck';
import { databaseReady } from './test-env';

// MOD-07 API gate (P-0634, TRX-418) on PostgreSQL: rule 17's five-country maximum, from the seeded
// entitlement to the table's own limit, and A24 acceptance item 6: the seeds read the caps and the
// 24-hour intro window, and no seeded value gives the intro or Maybe window 48 hours (OD-02,
// OD-03). Fixture rows are written as the worker (BYPASSRLS) and removed again.
const urls = { worker: process.env.WORKER_DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const made: string[] = [];

afterAll(async () => {
  if (ready && made.length > 0) {
    await worker`DELETE FROM users WHERE id = ANY(${`{${made.join(',')}}`}::uuid[])`;
  }
  await worker.end();
});

let member: string;
let countries: string[];
beforeAll(async () => {
  if (!ready) return;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p0634-${randomUUID()}@example.test`}, 'Synthetic', 'SUPER', true, now())
    RETURNING id::text AS id`;
  member = row!.id;
  made.push(member);
  countries = (
    await worker<{ iso2: string }[]>`SELECT iso2 FROM countries ORDER BY iso2 LIMIT 6`
  ).map((c) => c.iso2);
});

describe.skipIf(!ready)('MOD-07 API gate on PostgreSQL (P-0634)', () => {
  test('rule 17: international is Gold only, at most 5 countries in the seeded entitlement', async () => {
    const rows = await worker<{ role: string; value: unknown }[]>`
      SELECT role::text AS role, value FROM role_entitlements
       WHERE entitlement_key = 'discovery.international_countries' ORDER BY role`;
    const byRole = Object.fromEntries(rows.map((r) => [r.role, r.value]));
    expect(byRole.SUPER).toBe(5);
    for (const role of ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC']) {
      expect([0, null, undefined]).toContain(byRole[role] as never);
    }
  });

  test('rule 17: the table itself refuses a sixth country for one member, and keeps five', async () => {
    expect(countries).toHaveLength(6);
    const five = countries.slice(0, 5);
    await worker.begin(async (tx) => {
      for (const [i, country] of five.entries()) {
        await tx`INSERT INTO international_countries (user_id, country, position)
                 VALUES (${member}, ${country}, ${i})`;
      }
    });
    let refused = 'ok';
    try {
      await worker.begin(async (tx) => {
        await tx`INSERT INTO international_countries (user_id, country, position)
                 VALUES (${member}, ${countries[5]!}, 5)`;
      });
    } catch (error) {
      refused = (error as { code?: string }).code ?? String(error);
    }
    expect(refused).not.toBe('ok');
    const [count] = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM international_countries WHERE user_id = ${member}`;
    expect(count!.n).toBe(5);
  });

  test('A24 item 6: the seeds read the caps 25 and 50 and a 24-hour intro window; no intro or Maybe value is 48 hours', async () => {
    const rows = await worker<
      { key: string; value: unknown }[]
    >`SELECT key, value FROM remote_config`;
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    expect(byKey.get('discovery.daily_cap.basic')).toBe(25);
    expect(byKey.get('discovery.daily_cap.verified_free')).toBe(50);
    expect(byKey.get('intro.window_hours')).toBe(24);
    // Any seeded key about the intro or a Maybe match, in hours or seconds, is never 48 hours.
    const windowKeys = rows.filter((r) => /^(intro|match|maybe)\.|maybe/.test(r.key));
    expect(windowKeys.length).toBeGreaterThan(0);
    const fortyEight = windowKeys.filter((r) => {
      const n = typeof r.value === 'number' ? r.value : Number.NaN;
      return (
        (r.key.endsWith('_hours') && n === 48) || (r.key.endsWith('_seconds') && n === 48 * 3600)
      );
    });
    expect(fortyEight).toEqual([]);
  });
});

describe.skipIf(!ready)('MOD-07 API gate, rule 27: the deck query’s plan (P-0634)', () => {
  let pool: DeckPool;
  const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
  beforeAll(async () => {
    pool = await seedDeckPool(owner, 3000);
  }, 120_000);
  afterAll(async () => {
    await pool?.drop();
    await owner.end();
  }, 120_000);

  test('discovery_candidates() reads the pool through idx_profiles_geo and seq-scans none of the big tables', async () => {
    const notes: string[] = [];
    const probe = postgres(urls.owner ?? '', {
      max: 1,
      onnotice: (n) => notes.push(String(n.message)),
    });
    const viewer = pool.viewers[0]!;
    try {
      await probe.begin(async (tx) => {
        await tx.unsafe(`LOAD 'auto_explain'`);
        await tx.unsafe('SET LOCAL auto_explain.log_min_duration = 0');
        await tx.unsafe('SET LOCAL auto_explain.log_nested_statements = on');
        await tx.unsafe(`SET LOCAL auto_explain.log_level = 'notice'`);
        await tx`SELECT set_config('app.user_id', ${viewer}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        const rows =
          await tx`SELECT * FROM discovery_candidates(${viewer}::uuid, 'for_you', 50, false)`;
        expect(rows.length).toBeGreaterThan(0);
      });
    } finally {
      await probe.end();
    }
    const plans = notes.join('\n');
    // The pool statement is the one that joins profiles to users.
    expect(plans).toContain('idx_profiles_geo');
    const seq = [...plans.matchAll(/Seq Scan on (\w+)/g)].map((m) => m[1]);
    const big = ['profiles', 'users', 'reactions', 'blocks', 'pair_cooldowns'];
    expect(seq.filter((table) => big.includes(table!))).toEqual([]);
  }, 60_000);
});
