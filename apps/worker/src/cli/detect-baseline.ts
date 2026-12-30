// The staging attack baseline (P-1268, TRX-1042; GAP-MOD17-07): what each `security.detect.*`
// rule would have counted over a past period, so the production thresholds sit above normal
// traffic. The owner runs it against staging with the worker's settings (infra/README.md,
// "Staging attack baseline (owner)"):
//
//   railway run --service worker --environment staging -- \
//     pnpm --filter @1minitman/worker detect:baseline [--days 7 | --from <iso> --to <iso>]
//       [--window <minutes>] [--rule <rule>]… [--candidates 5,10,20] [--json]
//
// Read only (a read-only transaction on WORKER_DATABASE_URL). Prints counts only: no network,
// address or account. Exit 0 on a report, 2 on a usage problem.
import { DETECT_RULES, type DetectRule } from '@1minitman/contracts';
import { createDatabase } from '@1minitman/db';
import { loadEnv } from '../config/env';
import { detectBaseline, formatBaseline } from '../security/detect-baseline';

const usage = (problem: string): never => {
  console.error(
    'usage: detect:baseline [--days <n> | --from <iso> --to <iso>] [--window <minutes>]\n' +
      `       [--rule <${DETECT_RULES.join('|')}>]… [--candidates <n,n,…>] [--json]\n${problem}`,
  );
  process.exit(2);
};

const positive = (raw: string | undefined, name: string, max = Number.MAX_SAFE_INTEGER) => {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) usage(`${name} must be 1 to ${max}`);
  return value;
};

const args = process.argv.slice(2);
let days: number | undefined;
let from: Date | undefined;
let to: Date | undefined;
let windowMinutes: number | undefined;
let candidates: number[] | undefined;
let json = false;
const rules: DetectRule[] = [];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  const next = () => args[(i += 1)];
  if (arg === '--days') days = positive(next(), '--days', 90);
  else if (arg === '--from') from = new Date(next() ?? '');
  else if (arg === '--to') to = new Date(next() ?? '');
  else if (arg === '--window') windowMinutes = positive(next(), '--window', 1440);
  else if (arg === '--candidates') {
    candidates = (next() ?? '').split(',').map((part) => positive(part, '--candidates'));
  } else if (arg === '--rule') {
    const rule = next() ?? '';
    if (!(DETECT_RULES as readonly string[]).includes(rule)) usage(`unknown rule: ${rule}`);
    rules.push(rule as DetectRule);
  } else if (arg === '--json') json = true;
  else usage(`unknown argument: ${arg}`);
}
if (days !== undefined && (from || to)) usage('give --days or --from and --to, not both');
if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
  usage('--from and --to must be ISO dates');
}
const end = to ?? new Date();
const start = from ?? new Date(end.getTime() - (days ?? 7) * 86_400_000);

const env = loadEnv(process.env);
const database = createDatabase({
  url: env.WORKER_DATABASE_URL,
  surface: 'worker',
  appEnv: env.APP_ENV,
  applicationName: 'detect-baseline',
  max: 1,
});
try {
  const results = await detectBaseline(database, {
    from: start,
    to: end,
    ...(windowMinutes ? { windowMinutes } : {}),
    ...(candidates ? { candidates } : {}),
    ...(rules.length > 0 ? { rules } : {}),
  });
  console.log(
    json
      ? JSON.stringify(
          { from: start.toISOString(), to: end.toISOString(), rules: results },
          null,
          2,
        )
      : formatBaseline(results, start, end),
  );
} catch (error) {
  console.error(`detect:baseline: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
} finally {
  await database.close();
}
