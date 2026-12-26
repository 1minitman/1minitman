// The re-erasure step of the restore runbook (P-1060, TRX-836; 1MM-DB-06 §10.2; 1MM-DB-05 §13.3).
// Run it against a restored database before it serves traffic:
//
//   RESTORE_DATABASE_URL=postgres://... APP_ENV=... bun src/cli/replay-erasures.ts
//
// It reads the erasure log (`erasure-log/` in the `backups` bucket), schedules again every logged
// erasure whose member is not a tombstone in this database, runs them through the erasure engine
// (legal holds still apply) and then runs every purge once. It prints counts only; `failed` must
// be 0. Running it twice is safe.
//
// Settings, named as in `.env.example`:
//
//   RESTORE_DATABASE_URL          the restored database (a login that can write every table)
//   APP_ENV                       the environment; production is refused while erasure is gated
//   R2_BUCKET_BACKUPS, R2_ACCOUNT_ID (or R2_ENDPOINT), R2_BACKUPS_ACCESS_KEY_ID and
//   R2_BACKUPS_SECRET_ACCESS_KEY  the erasure log
//
// The media and exports bucket settings the worker uses are needed too outside `local`.
import { createDatabase } from '@1minitman/db';
import { erasureLogFromProcess } from '../erasure/log';
import { purgeJobsFrom, replayErasures } from '../erasure/replay';
import { exportStorageFromProcess } from '../exports/settings';
import { jobs } from '../jobs';
import { mediaStorageFromProcess } from '../media/settings';
import { createLogger } from '../platform/logger';

const env = process.env;
const usage = (problem: string): never => {
  console.error(
    `usage: RESTORE_DATABASE_URL=... bun src/cli/replay-erasures.ts --since <dump time> [--dry-run]\n${problem}`,
  );
  process.exit(2);
};
// --since <ISO time of the restored dump> (required) and --dry-run (review of #1028).
const args = process.argv.slice(2);
let sinceText: string | undefined;
let dryRun = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--since') sinceText = args[(i += 1)];
  else if (args[i] === '--dry-run') dryRun = true;
  else usage(`unknown argument: ${args[i]}`);
}
const since = new Date(sinceText ?? '');
if (!sinceText || Number.isNaN(since.getTime())) {
  usage('missing or unreadable --since <the restored dump time, ISO 8601>');
}
const missing = ['RESTORE_DATABASE_URL', 'APP_ENV'].filter((name) => !env[name]?.trim());
if (missing.length > 0) usage(`missing settings: ${missing.join(', ')}`);
const log = erasureLogFromProcess();
if (!log.ok) usage(`missing settings for the erasure log: ${log.missing.join(', ')}`);

const database = createDatabase({
  url: env.RESTORE_DATABASE_URL!,
  surface: 'worker',
  appEnv: env.APP_ENV!,
  max: 2,
  applicationName: 'replay-erasures',
});
try {
  const counts = await replayErasures(
    database,
    {
      media: mediaStorageFromProcess,
      exports: exportStorageFromProcess,
      log: () => log,
      appEnv: () => env.APP_ENV,
      purges: purgeJobsFrom(jobs),
    },
    { logger: createLogger('warn', { service: 'replay-erasures' }), since, dryRun },
  );
  console.log(JSON.stringify(counts));
  process.exitCode = counts.failed === 0 ? 0 : 1;
} finally {
  await database.close();
}
