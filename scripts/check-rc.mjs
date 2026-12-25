// `pnpm check:rc [--write]` (P-0990, TRX-765; MOD-19-QA-01 part d, GAP-MOD19-09): the release
// candidate's checks, in one run on one commit, with a record of them. It refuses a tree with
// uncommitted changes, then runs every step of `pnpm check` (format, lint, repository rules,
// typecheck, and every package's tests with their integration suites on the database of the
// standard environment, as `pnpm test` does), reads the database server's facts
// (`pnpm --filter @1minitman/db server-facts`) and the contract freeze's uncovered list. It prints
// the result; with --write it also writes docs/log/release-candidates/<tag or commit>.md. It never
// commits, pushes or tags: the record is left for whoever ran it. Exit 0 when everything passed.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The steps of `pnpm check`, in its order (package.json). */
export const STEPS = ['format:check', 'lint', 'check:repo', 'typecheck', 'test'];
export const RECORDS = 'docs/log/release-candidates';
const UNCOVERED = 'apps/api/src/surfaces/contract-freeze.uncovered.ts';

/**
 * Each package's test counts from turbo's prefixed output (`@1minitman/db:test:  12 pass`): bun's
 * `N pass` / `N fail`, vitest's `Tests  N passed | M failed (T)`, node's `# pass N` / `# fail N`.
 */
export const packageCounts = (output) => {
  const counts = {};
  const add = (name, key, value) => {
    counts[name] ??= { pass: 0, fail: 0 };
    counts[name][key] += value;
  };
  for (const line of output.split('\n')) {
    const prefixed = /^(@1minitman\/[a-z0-9-]+):test:\s*(.*)$/.exec(line);
    if (!prefixed) continue;
    const [, name, rest] = prefixed;
    const bun = /^(\d+) (pass|fail)$/.exec(rest.trim());
    if (bun) add(name, bun[2], Number(bun[1]));
    const vitest = /^Tests\s+(?:(\d+) failed \| )?(\d+) passed/.exec(rest.trim());
    if (vitest) {
      add(name, 'pass', Number(vitest[2]));
      if (vitest[1]) add(name, 'fail', Number(vitest[1]));
    }
    const node = /^# (pass|fail) (\d+)$/.exec(rest.trim());
    if (node) add(name, node[1], Number(node[2]));
  }
  return counts;
};

/** How many operations the contract freeze still lists as untested (GAP-MOD19-10). */
export const uncoveredCount = (text) => {
  const list = /UNCOVERED_OPERATIONS[^=]*=\s*\[([^\]]*)\]/.exec(text);
  if (!list) return null;
  return (list[1].match(/'[^']*'|"[^"]*"/g) ?? []).length;
};

/**
 * The candidate's verdict: every step passed, the server was read and is as the schema needs, and
 * the contract freeze lists no untested operation (an unreadable list is not a pass).
 */
export const candidatePassed = ({ steps, server, uncovered }) =>
  steps.every((step) => step.exit === 0) &&
  server !== null &&
  server.problems.length === 0 &&
  uncovered === 0;

/** The record's file name: the tag (or the commit's first 12), safe as one path segment. */
export const recordName = (tag, commit) =>
  `${(tag ?? commit.slice(0, 12)).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '')}.md`;

/** The record of one run, as markdown (prettier formats it after it is written). */
export const renderRecord = (run) => {
  const ok = (passed) => (passed ? 'pass' : 'FAIL');
  const lines = [
    `# Release candidate ${run.tag ?? run.commit.slice(0, 12)}`,
    '',
    `- Commit: \`${run.commit}\``,
    `- Tag: ${run.tag ? `\`${run.tag}\`` : 'none (untagged)'}`,
    `- Run: ${run.at}`,
    `- Result: **${run.passed ? 'PASS' : 'FAIL'}**`,
    '',
    '## Steps of `pnpm check`',
    '',
    '| Step | Result | Seconds |',
    '| ---- | ------ | ------- |',
    ...run.steps.map((step) => `| \`${step.name}\` | ${ok(step.exit === 0)} | ${step.seconds} |`),
    '',
    '## Tests by package',
    '',
    '| Package | Pass | Fail |',
    '| ------- | ---- | ---- |',
    ...Object.entries(run.packages)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, c]) => `| \`${name}\` | ${c.pass} | ${c.fail} |`),
    '',
    '## Database server',
    '',
    run.server
      ? `PostgreSQL ${run.server.facts.version}; ${Object.entries(run.server.facts.extensions)
          .map(([name, version]) => `${name} ${version}`)
          .join(', ')}. ${
          run.server.problems.length === 0
            ? 'As the schema needs.'
            : `Problems: ${run.server.problems.join('; ')}.`
        }`
      : 'Not read (the server facts step failed).',
    '',
    '## Contract freeze',
    '',
    run.uncovered === null
      ? 'The uncovered list could not be read.'
      : `${run.uncovered} built operations untested by any request (GAP-MOD19-10 wants 0).`,
    '',
  ];
  return lines.join('\n');
};

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
/** `fn`'s value, or `fallback` when it throws. */
const attempt = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

const main = () => {
  const write = process.argv.includes('--write');
  if (git('status', '--porcelain') !== '') {
    console.error('check:rc: the tree has uncommitted changes; a candidate is one commit.');
    process.exit(2);
  }
  const commit = git('rev-parse', 'HEAD');
  // The candidate's tag, if HEAD has one exactly.
  const tag = attempt(() => git('describe', '--exact-match', '--tags', 'HEAD'), null);
  const steps = [];
  let testOutput = '';
  for (const name of STEPS) {
    const started = Date.now();
    console.log(`check:rc: ${name}`);
    const run = spawnSync('pnpm', ['-s', name], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 30,
    });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    if (name === 'test') testOutput = output;
    const exit = run.status ?? 1;
    steps.push({ name, exit, seconds: Math.round((Date.now() - started) / 1000) });
    console.log(`check:rc: ${name} ${exit === 0 ? 'passed' : `failed (exit ${exit})`}`);
  }
  const facts = spawnSync('pnpm', ['--filter', '@1minitman/db', '-s', 'server-facts', '--json'], {
    cwd: root,
    encoding: 'utf8',
  });
  const server = attempt(() => JSON.parse(facts.stdout.trim().split('\n').at(-1)), null);
  const uncovered = attempt(
    () => uncoveredCount(readFileSync(join(root, UNCOVERED), 'utf8')),
    null,
  );
  const run = {
    commit,
    tag,
    at: new Date().toISOString(),
    steps,
    packages: packageCounts(testOutput),
    server,
    uncovered,
  };
  run.passed = candidatePassed(run);
  const record = renderRecord(run);
  console.log(record);
  if (write) {
    mkdirSync(join(root, RECORDS), { recursive: true });
    const file = join(RECORDS, recordName(tag, commit));
    writeFileSync(join(root, file), record);
    spawnSync('pnpm', ['exec', 'prettier', '--write', file], { cwd: root });
    console.log(`check:rc: wrote ${file} (not committed)`);
  }
  process.exit(run.passed ? 0 : 1);
};

if (import.meta.url === new URL(process.argv[1], 'file://').href) main();
