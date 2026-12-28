import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { LocalLoginsRefusedError, shouldCreateLocalLogins } from '../local-logins';

// Applies roles/roles.sql (group roles + grants). On a local or CI database it also creates the
// throwaway login users from roles/local-logins.sql (never on a hosted one: ../local-logins.ts).
// Idempotent.
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) {
  console.error('DATABASE_MIGRATION_URL is not set. Copy .env.example to .env.development first.');
  process.exit(1);
}
const dir = join(import.meta.dirname, '..', '..', 'roles');
let isLocal: boolean;
try {
  isLocal = shouldCreateLocalLogins(process.env.APP_ENV, url);
} catch (error) {
  if (!(error instanceof LocalLoginsRefusedError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  await sql.unsafe(readFileSync(join(dir, 'roles.sql'), 'utf8')).simple();
  console.log('roles and grants applied');
  if (isLocal) {
    await sql.unsafe(readFileSync(join(dir, 'local-logins.sql'), 'utf8')).simple();
    console.log(
      'local login users ready (minitman_api, minitman_admin, minitman_worker, minitman_queue, minitman_backup)',
    );
  }
  // P-1144 (TRX-918): the statement limit per login, after the logins exist.
  await sql.unsafe(readFileSync(join(dir, 'login-limits.sql'), 'utf8')).simple();
  console.log('statement limits per login applied');
} finally {
  await sql.end();
}
