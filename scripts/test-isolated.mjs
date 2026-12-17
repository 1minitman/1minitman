// `pnpm test:isolated`: the local opt-in twin of CI's "One test database per package"
// (MOD-00-QA-followup-local-test-db-per-package, P-0347). `pnpm test` is unchanged and still
// runs every package on the one local database. This runs it with packages/db, apps/api and
// apps/worker each on a copy of their own, so one package's rows and locks never reach another's
// tests, as in CI (P-0329).
//
//   pnpm test:isolated [--from <database>] [--keep] [-- <turbo arguments>]
//
// 1. Copies the migrated source database (default: the one in DATABASE_MIGRATION_URL of
//    .env.development) once per package, as <source>_local_<run>_<package>, with FILE_COPY so
//    no test pays the copies' checkpoint (P-0350). PostgreSQL copies a
//    template only while nobody else is connected to it: stop `pnpm dev`, or name a database
//    nobody uses with --from (it must be migrated, with roles applied).
// 2. Writes each package's .env.ci-test-database, which its `test` script reads after
//    .env.development, then runs `pnpm test` with any arguments after `--`.
// 3. Always deletes those files afterwards, also on Ctrl-C or a failure, so the next plain
//    `pnpm test` uses the one database again; drops the copies unless --keep.
//
// Local only: CI has its own step (scripts/ci-test-databases.mjs).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';

const PACKAGES = ['packages/db', 'apps/api', 'apps/worker'];
const ENV_FILE = '.env.ci-test-database';
const URL_KEY = /^([A-Z_]*DATABASE[A-Z_]*_URL)=(.+)$/;
const NAME = /^[a-z0-9_]{1,63}$/;
const root = join(import.meta.dirname, '..');

const fail = (message) => {
  console.error(`test:isolated: ${message}`);
  process.exit(2);
};

if (process.env.CI) fail('local only; CI runs its own step (scripts/ci-test-databases.mjs)');

const args = process.argv.slice(2);
const split = args.indexOf('--');
const own = split === -1 ? args : args.slice(0, split);
const passOn = split === -1 ? [] : args.slice(split + 1);
let from;
let keep = false;
for (let i = 0; i < own.length; i += 1) {
  if (own[i] === '--keep') keep = true;
  else if (own[i] === '--from' && own[i + 1]) from = own[(i += 1)];
  else
    fail(`unknown argument ${own[i]} (use --from <database>, --keep, then -- <turbo arguments>)`);
}

const urls = readFileSync(join(root, '.env.development'), 'utf8')
  .split('\n')
  .map((line) => URL_KEY.exec(line.trim()))
  .filter(Boolean)
  .map((match) => [match[1], match[2]]);
const migration = urls.find(([key]) => key === 'DATABASE_MIGRATION_URL')?.[1];
if (!migration) fail('DATABASE_MIGRATION_URL is not in .env.development');
const source = from ?? new URL(migration).pathname.slice(1);
if (!NAME.test(source)) fail(`unexpected database name ${source}`);
const withDatabase = (url, database) => {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
};
// One run's copies carry their own suffix, so two runs from the same source never drop each
// other's databases (each drops only its own).
const run = randomBytes(3).toString('hex');
const copies = PACKAGES.map((pkg) => ({
  pkg,
  database: `${source}_local_${run}_${pkg.split('/').pop()}`,
}));
for (const { database } of copies) if (!NAME.test(database)) fail(`name too long: ${database}`);

const admin = postgres(withDatabase(migration, 'postgres'), { max: 1, onnotice: () => {} });
const cleanUp = async () => {
  for (const { pkg } of copies) rmSync(join(root, pkg, ENV_FILE), { force: true });
  if (!keep) {
    for (const { database } of copies) {
      await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`.catch(() => {});
    }
  }
  await admin.end({ timeout: 5 });
};

let code;
try {
  for (const { pkg, database } of copies) {
    await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`;
    try {
      await admin`CREATE DATABASE ${admin(database)} TEMPLATE ${admin(source)} STRATEGY FILE_COPY`;
    } catch (error) {
      const busy = /being accessed by other users/.test(String(error?.message));
      throw new Error(
        busy
          ? `${source} has other connections, so it cannot be copied: stop \`pnpm dev\`, or use --from <database nobody uses>`
          : `could not copy ${source}: ${error?.message ?? error}`,
        { cause: error },
      );
    }
    const lines = urls.map(([key, url]) => `${key}=${withDatabase(url, database)}`);
    writeFileSync(join(root, pkg, ENV_FILE), `${lines.join('\n')}\n`);
    console.log(`${pkg}: database ${database} (${lines.length} URLs)`);
  }
  const child = spawn('pnpm', ['test', ...passOn], { cwd: root, stdio: 'inherit' });
  const stop = () => child.kill('SIGINT');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  code = await new Promise((resolve) => child.on('close', (status) => resolve(status ?? 1)));
} catch (error) {
  console.error(`test:isolated: ${error.message}`);
  code = 2;
} finally {
  await cleanUp();
}
process.exit(code);
