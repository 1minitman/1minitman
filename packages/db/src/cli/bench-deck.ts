import postgres from 'postgres';
import { seedDeckPool } from '../test-fixtures-deck';

// MOD-07 rule 27 (P-0634, TRX-418): the deck's query timed on seeded data, for the gate entry.
// Local and throwaway only: it refuses an APP_ENV other than local or test, seeds a synthetic pool
// (test-fixtures-deck.ts) as the owner, times discovery_candidates() as the member API login
// (app_api, the viewer's member context) for many viewers, prints p50, p95 and max, and removes the
// pool again. The deck's other work on a cache miss is Redis and the card reads; the query is its
// database-heavy step. Usage: bun src/cli/bench-deck.ts [pool size, default 5000] [calls, 400].
//
// Not a CI check: enforcing the budget in CI is a CI change, owner-reserved (the gate's gap).

const env = process.env.APP_ENV || 'local';
if (!['local', 'test'].includes(env)) {
  console.error(`bench-deck runs on a local throwaway database only (APP_ENV=${env})`);
  process.exit(2);
}
const size = Number(process.argv[2] ?? 5000);
const calls = Number(process.argv[3] ?? 400);
const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', { max: 1, onnotice: () => {} });
const api = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });

const pool = await seedDeckPool(owner, size);
const times: number[] = [];
let rows = 0;
try {
  // Warm the plan and the cache once, as a running API would be.
  for (const viewer of pool.viewers.slice(0, 5)) await timed(viewer);
  for (let i = 0; i < calls; i += 1) {
    const viewer = pool.viewers[i % pool.viewers.length]!;
    times.push(await timed(viewer));
  }
} finally {
  await pool.drop();
  await Promise.all([owner.end(), api.end()]);
}

async function timed(viewer: string): Promise<number> {
  const start = performance.now();
  await api.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${viewer}, true)`;
    const found =
      await tx`SELECT * FROM discovery_candidates(${viewer}::uuid, 'for_you', 50, false)`;
    rows += found.length;
  });
  return performance.now() - start;
}

const sorted = [...times].sort((a, b) => a - b);
const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
const ms = (n: number) => `${n.toFixed(1)} ms`;
console.log(
  `deck query on ${size} members, ${calls} calls, ${(rows / calls).toFixed(1)} candidates a call: ` +
    `p50 ${ms(at(0.5))}, p95 ${ms(at(0.95))}, max ${ms(sorted[sorted.length - 1]!)} (budget p95 300 ms)`,
);
process.exit(at(0.95) < 300 ? 0 : 1);
