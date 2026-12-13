import postgres from 'postgres';
import { readRemoteConfigKeys, renderRemoteConfigKeys } from '../remote-config-keys';

// `pnpm db:config-keys`: writes src/generated/remote-config-keys.ts from the remote_config rows
// of a migrated database (MOD-02-DB-01). Run it after `pnpm db:migrate` whenever a migration adds,
// removes or retypes a key; a test fails while the file and the database differ.
// It reads every column of every key, which only the admin login may (migration 0095).
const url = process.env.ADMIN_DATABASE_URL;
if (!url) {
  console.error('ADMIN_DATABASE_URL is not set. Copy .env.example to .env.development first.');
  process.exit(1);
}

const target = new URL('../generated/remote-config-keys.ts', import.meta.url);
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const rows = await readRemoteConfigKeys(sql);
  await Bun.write(target, renderRemoteConfigKeys(rows));
  console.log(`config-keys: ${rows.length} key(s) written to src/generated/remote-config-keys.ts`);
} finally {
  await sql.end();
}
