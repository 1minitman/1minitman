import { checkRulePattern } from '@1minitman/contracts';
import { createAbuseRuleEvaluator, MAX_CHECKED_TEXT, type AbuseRule } from './index';

// MOD-09 rule 29 (P-0482): the timings abuse-rules.test.ts asserts, taken in their own `bun`
// process and printed as JSON. Not a test file: the test runs it with Bun.spawnSync, so the API
// suite's own process (timers, garbage collection of other files) stays out of the measured runs.
// Each figure is the best of three runs after one warm-up.
//
// P-1223 (TRX-997): each figure is the process's CPU time (user plus system), not the wall clock.
// The work is one thread of regex matching, so on an idle machine the two agree; on a loaded one
// the wall clock also counts the time this process waited for a CPU, which is the machine's, not
// the evaluator's (a loaded run read 400.2 ms where an idle one reads 60 to 80). The budget it is
// held to is unchanged.

const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

const best = async (run: () => unknown | Promise<unknown>) => {
  await run();
  let fastest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i += 1) {
    const started = cpuMs();
    await run();
    fastest = Math.min(fastest, cpuMs() - started);
  }
  return fastest;
};

const digits = '1'.repeat(MAX_CHECKED_TEXT);
const letters = 'a'.repeat(MAX_CHECKED_TEXT);
const words = 'ab '.repeat(MAX_CHECKED_TEXT / 3);
const at = '@a'.repeat(MAX_CHECKED_TEXT / 2);
const shapes: [string, string][] = [
  // One unbounded repeat, the worst accepted case: quadratic in the text.
  ['\\d*x', digits],
  ['\\d+x', digits],
  ['a*b', letters],
  ['.*=', letters],
  ['\\w+!', letters],
  ['[a-z ]*!', words],
  ['\\d*x|foo|ba?r', digits],
  // At the cap of four atoms after the unbounded repeat.
  ['\\d*\\d\\d\\dx', digits],
  ['.*...=', letters],
  // Bounded repeats only, at the path limit.
  ['\\d{0,7}\\d{0,7}\\d{0,7}x', digits],
  ['\\d{0,20}\\d{0,20}x', digits],
  ['a{0,20}a{0,20}b', letters],
  // The seeded rules (0098 bounds contact_details).
  [
    '(\\+?\\d[\\d\\s-]{4,20}\\d|@[a-z0-9_.]{3}|https?://|www\\.|\\.(com|ng|net|org)(\\W|$)|whatsapp|telegram|instagram|snapchat|wa\\.me|t\\.me)!',
    digits,
  ],
  ['(send (me )?money|bank|account number|gift ?card|crypto|usdt|airtime)!', words],
  ['@[a-z0-9_.]{3}!', at],
];

// P-1223: the positive control of the CPU clock, given by the test on the command line: a nested
// quantifier, which the pattern check refuses and which backtracks exponentially. On 26 characters
// it takes about 0.6 s of CPU here (Bun's engine stops near 0.7 s). Measured once on the same
// clock, it must read far over one rule's budget, or the clock is not counting regex work.
const catastrophic = process.argv[2];
if (!catastrophic) throw new Error('usage: abuse-rules.timing.ts <catastrophic pattern>');
let control = { ok: true, ms: 0 };

const shapeTimes: { pattern: string; ok: boolean; ms: number }[] = [];
for (const [pattern, text] of [...shapes, [catastrophic, `${'a'.repeat(26)}!`]] as const) {
  const ok = checkRulePattern(pattern).ok;
  const regex = new RegExp(pattern, 'iu');
  if (pattern === catastrophic) {
    const started = cpuMs();
    regex.test(text);
    control = { ok, ms: cpuMs() - started };
    continue;
  }
  shapeTimes.push({ pattern, ok, ms: await best(() => regex.test(text)) });
}

// One evaluate at the highest cap the key allows (0098: 1 to 10), each rule at the atom cap. The
// per-rule backstop is lifted so that no rule is skipped and the whole run is measured.
const cap = 10;
const rules: AbuseRule[] = Array.from({ length: cap }, (_, i) => ({
  id: `slow${i}`,
  key: `slow${i}`,
  kind: 'regex',
  pattern: `\\d*\\d\\d\\d${String.fromCharCode(97 + i)}`,
  action: 'block_inline',
  version: 1,
  regexCap: cap,
}));
let failures = 0;
let matches = 0;
const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const evaluator = createAbuseRuleEvaluator({
  source: { activeRules: async () => rules },
  hits: { record: async () => undefined },
  failures: { record: async () => void (failures += 1) },
  logger: silent,
  budgetMs: 60_000,
});
const text = '1'.repeat(MAX_CHECKED_TEXT);
const bestMs = await best(async () => {
  matches += (await evaluator.evaluate({ surface: 'message', text, locale: 'en' })).matches.length;
});

console.log(
  JSON.stringify({
    control,
    shapes: shapeTimes,
    cap: {
      rules: rules.length,
      allAccepted: rules.every((rule) => checkRulePattern(rule.pattern!).ok),
      matches,
      failures,
      bestMs,
    },
  }),
);
