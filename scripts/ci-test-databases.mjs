// One test database per package in CI (MOD-00-OPS-followup-ci-db-per-package, P-0329; the
// owner's option A, 11 Dec 2026). The package suites run side by side under `pnpm test`; on one
// shared database, one package's rows and locks reached another's tests. This copies the
// migrated, seeded CI database (`CREATE DATABASE … TEMPLATE`, so it is exactly what the earlier
// steps built) once for each package below, and writes that package's `.env.ci-test-database`
// with every database URL of `.env.development` pointed at its copy. The copies use STRATEGY
// FILE_COPY, not PostgreSQL's default WAL_LOG: WAL_LOG leaves every copied page in shared
// buffers for the next checkpoint, and the first DROP DATABASE in the suites (backups.dump's
// restore target) then flushed all three, past its hook's 5 s (P-0350: 1.9 s against 0.24 s
// locally). FILE_COPY checkpoints here, before any test runs. The package's `test` script reads
// that file after `.env.development` (a later `--env-file` wins; a missing one is ignored),
// so a local run, which has no such file, is unchanged. The file is git-ignored (`.env.*`).
//
// CI only: it refuses to run without `CI`, so it never drops a developer's database.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The packages whose tests use the database, each with its own copy. */
const PACKAGES = ['packages/db', 'apps/api', 'apps/worker'];
const ENV_FILE = '.env.ci-test-database';
const URL_KEY = /^([A-Z_]*DATABASE[A-Z_]*_URL)=(.+)$/;

/** The database URLs of an env file's text, as [key, url] pairs. */
const databaseUrls = (text) =>
  text
    .split('\n')
    .map((line) => URL_KEY.exec(line.trim()))
    .filter(Boolean)
    .map((match) => [match[1], match[2]]);

/** The same URL with its database name replaced. */
const withDatabase = (url, database) => {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
};

/** `minitman_test_db`, `minitman_test_api`, `minitman_test_worker`. */
const databaseFor = (base, pkg) => `${base}_test_${pkg.split('/').pop()}`;

if (!process.env.CI) {
  console.error('ci-test-databases: CI only (it drops and makes databases); CI is not set');
  process.exit(1);
}
const root = join(import.meta.dirname, '..');
const urls = databaseUrls(readFileSync(join(root, '.env.development'), 'utf8'));
const migration = urls.find(([key]) => key === 'DATABASE_MIGRATION_URL')?.[1];
if (!migration) throw new Error('DATABASE_MIGRATION_URL is not in .env.development');
const base = new URL(migration).pathname.slice(1);
const maintenance = withDatabase(migration, 'postgres');
for (const pkg of PACKAGES) {
  const database = databaseFor(base, pkg);
  if (!/^[a-z0-9_]+$/.test(database)) throw new Error(`unexpected database name ${database}`);
  execFileSync(
    'psql',
    [
      maintenance,
      '-v',
      'ON_ERROR_STOP=1',
      '-q',
      '-c',
      `DROP DATABASE IF EXISTS ${database}`,
      '-c',
      `CREATE DATABASE ${database} TEMPLATE ${base} STRATEGY FILE_COPY`,
    ],
    { stdio: 'inherit' },
  );
  const lines = urls.map(([key, url]) => `${key}=${withDatabase(url, database)}`);
  writeFileSync(join(root, pkg, ENV_FILE), `${lines.join('\n')}\n`);
  console.log(`${pkg}: database ${database} (${lines.length} URLs)`);
}
