// The restore step of the backup runbook (MOD-00-WRK-02; [TR §10.3], TRX-011). Decrypts one
// encrypted dump downloaded from the `backups` bucket and streams it into pg_restore:
//
//   RESTORE_DATABASE_URL=postgres://... bun src/cli/restore-dump.ts <file.pgdump.enc> [--no-owner]
//
// The target must be an EMPTY database in an isolated environment, never staging for a
// production dump (1MM-DB-06 section 10). Needs AWS_REGION, AWS_ACCESS_KEY_ID,
// AWS_SECRET_ACCESS_KEY and AWS_KMS_KEY_ID for KMS Decrypt, and pg_restore of the server's major
// version on PATH (or PG_RESTORE_PATH). After a restore, replay erasures and run the retention
// jobs before the database serves traffic (TRX-011).
import { createKmsDataKeys } from '../backups/data-keys';
import { RESTORE_OPTIONS, restoreDump, type RestoreOption } from '../backups/restore';

const [file, ...flags] = process.argv.slice(2);
const unknown = flags.filter((flag) => !RESTORE_OPTIONS.includes(flag as RestoreOption));
const env = process.env;
const missing = [
  'RESTORE_DATABASE_URL',
  'AWS_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_KMS_KEY_ID',
].filter((name) => !env[name]?.trim());
if (!file || unknown.length > 0 || missing.length > 0) {
  console.error(
    'usage: RESTORE_DATABASE_URL=... bun src/cli/restore-dump.ts <file.pgdump.enc> ' +
      `[${RESTORE_OPTIONS.join(' ')}]` +
      (unknown.length ? `\nunknown options: ${unknown.join(' ')}` : '') +
      (missing.length ? `\nmissing settings: ${missing.join(', ')}` : ''),
  );
  process.exit(2);
}

await restoreDump({
  source: Bun.file(file).stream(),
  dataKeys: createKmsDataKeys({
    region: env.AWS_REGION!,
    accessKeyId: env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
    keyId: env.AWS_KMS_KEY_ID!,
  }),
  pgRestore: env.PG_RESTORE_PATH?.trim() || 'pg_restore',
  databaseUrl: env.RESTORE_DATABASE_URL!,
  extra: flags as RestoreOption[],
});
console.log('restore finished');
