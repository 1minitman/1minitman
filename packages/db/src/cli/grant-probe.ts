import postgres from 'postgres';
import { ProbeRefusedError, probeDatabase, probeTarget } from '../grant-probe';

// `bun src/cli/grant-probe.ts --sequence <name> [--privilege USAGE] --cwd <package> -- <tests…>`
// (P-0986, TRX-761). Proves that a grant the member API's group role holds is used: it takes the
// privilege from `app_api`, runs the named tests (the member pool connects as a login in
// `app_api`, so they run without it), reports how they did, and gives the privilege back, whatever
// happened. A test that fails without the grant is what guards it. Local throwaway databases only
// (`../grant-probe.ts`): run it after `migrate` and `roles` on a `t_…` database, with the same
// environment the tests use. The tests run twice: with the grant (they must pass), then without.
// Exit 0 when they fail without it (it is used), 1 when they still pass (nothing here needs it),
// 2 on a refusal, a setup error, or tests that fail even with the grant.

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const split = args.indexOf('--');
const tests = split >= 0 ? args.slice(split + 1) : [];

let target: ReturnType<typeof probeTarget>;
let database: string;
try {
  database = probeDatabase(process.env.APP_ENV, process.env.DATABASE_MIGRATION_URL);
  const sequence = flag('sequence');
  const table = flag('table');
  target = probeTarget({
    kind: sequence ? 'sequence' : table ? 'table' : '',
    name: sequence ?? table ?? '',
    privilege: flag('privilege') ?? 'USAGE',
  });
  if (tests.length === 0) throw new ProbeRefusedError('Name the tests to run after --.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const cwd = flag('cwd') ?? process.cwd();

const sql = postgres(process.env.DATABASE_MIGRATION_URL!, { max: 1, onnotice: () => {} });
const object = sql(target.name);
const kind = target.kind === 'sequence' ? sql`SEQUENCE` : sql`TABLE`;
const held = async () => {
  const [row] =
    target.kind === 'sequence'
      ? await sql<{ held: boolean }[]>`
          SELECT has_sequence_privilege('app_api', ${target.name}, ${target.privilege}) AS held`
      : await sql<{ held: boolean }[]>`
          SELECT has_table_privilege('app_api', ${target.name}, ${target.privilege}) AS held`;
  return row!.held;
};

/** Runs the tests; the failure count from bun's summary (a partial run's exit code may be the
 * coverage floor's, so it is not read), whether a permission refusal shows, and the failing names. */
const runTests = async () => {
  const run = Bun.spawn(['bun', 'test', '--timeout', '20000', ...tests], {
    cwd,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  await run.exited;
  const text = out + err;
  const fails = Number(/^\s*(\d+) fail$/m.exec(text)?.[1] ?? Number.NaN);
  return {
    fails,
    denied: text.includes('42501') || text.includes('permission denied'),
    names: [...new Set(text.split('\n').filter((line) => line.startsWith('(fail) ')))],
  };
};

if (!(await held())) {
  console.error(`app_api does not hold ${target.privilege} on ${target.name}: nothing to probe.`);
  await sql.end();
  process.exit(2);
}
// With the grant the tests must pass, or a failure without it would prove nothing.
const baseline = await runTests();
if (baseline.fails !== 0) {
  console.error(`With the grant the tests fail (${baseline.fails}): fix them before probing.`);
  for (const name of baseline.names.slice(0, 12)) console.error(`  ${name}`);
  await sql.end();
  process.exit(2);
}
console.log(`${database}: with ${target.privilege} on ${target.name}, the tests pass`);
try {
  await sql`REVOKE ${sql.unsafe(target.privilege)} ON ${kind} ${object} FROM app_api`;
  console.log(`${target.privilege} on ${target.name} taken from app_api`);
  const without = await runTests();
  console.log(
    `without it: ${without.fails} failing${without.denied ? ', permission denied (42501) seen' : ', no 42501 in the output (the code may catch and log it)'}`,
  );
  // The tests that failed, by name: the ones that guard the grant.
  for (const name of without.names.slice(0, 12)) console.log(`  ${name}`);
  // Used: the tests pass with the grant and fail without it.
  const used = without.fails > 0;
  process.exitCode = used ? 0 : 1;
  console.log(used ? 'USED: the tests need it' : 'NOT PROVEN: the tests pass without it');
} finally {
  await sql`GRANT ${sql.unsafe(target.privilege)} ON ${kind} ${object} TO app_api`;
  console.log(`${target.privilege} on ${target.name} given back to app_api`);
  await sql.end();
}
