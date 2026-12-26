// The restore step of the backup runbook (MOD-00-WRK-02; [TR §10.3], TRX-011, 1MM-ADR-0082).
// Decrypts one encrypted dump downloaded from the `backups` bucket and streams it into
// pg_restore:
//
//   RESTORE_DATABASE_URL=postgres://... bun src/cli/restore-dump.ts <file.pgdump.enc> [--no-owner]
//
// The target must be an EMPTY database in an isolated environment, never staging for a
// production dump (1MM-DB-06 section 10). The file's header says how its data key was wrapped:
//
//   keypair (before production)  BACKUP_PRIVATE_KEY, the private key of the pair, copied from the
//                                password manager into this shell for this restore only (read
//                                it with `read -rs BACKUP_PRIVATE_KEY; export BACKUP_PRIVATE_KEY`
//                                so it stays out of the shell history; unset it afterwards)
//   kms (production)             AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and
//                                AWS_KMS_KEY_ID of a principal allowed kms:Decrypt on the key
//
// Also needs pg_restore of the server's major version on PATH (or PG_RESTORE_PATH). After a
// restore, run `src/cli/replay-erasures.ts` against the restored database before it serves
// traffic: it re-applies the erasures executed after the backup and runs every purge (TRX-011,
// TRX-836; the runbook is 1MM-DB-05 §13.3).
import { createKeyPairDataKeys, createKmsDataKeys, type KeyMode } from '../backups/data-keys';
import { ENVELOPE_MODE_BYTES, envelopeModeOf } from '../backups/envelope';
import { RESTORE_OPTIONS, restoreDump, type RestoreOption } from '../backups/restore';

const NEEDS: Record<KeyMode, string[]> = {
  keypair: ['BACKUP_PRIVATE_KEY'],
  kms: ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_KMS_KEY_ID'],
};

const [file, ...flags] = process.argv.slice(2);
const unknown = flags.filter((flag) => !RESTORE_OPTIONS.includes(flag as RestoreOption));
const env = process.env;
const usage = (problem: string) => {
  console.error(
    'usage: RESTORE_DATABASE_URL=... bun src/cli/restore-dump.ts <file.pgdump.enc> ' +
      `[${RESTORE_OPTIONS.join(' ')}]\n${problem}`,
  );
  process.exit(2);
};
if (!file) usage('missing: the encrypted dump file');
if (unknown.length > 0) usage(`unknown options: ${unknown.join(' ')}`);

const start = new Uint8Array(await Bun.file(file!).slice(0, ENVELOPE_MODE_BYTES).arrayBuffer());
const { mode } = envelopeModeOf(start);
const missing = ['RESTORE_DATABASE_URL', ...NEEDS[mode]].filter((name) => !env[name]?.trim());
if (missing.length > 0)
  usage(`this dump was sealed in ${mode} mode; missing settings: ${missing.join(', ')}`);

await restoreDump({
  source: Bun.file(file!).stream(),
  dataKeys:
    mode === 'kms'
      ? createKmsDataKeys({
          region: env.AWS_REGION!,
          accessKeyId: env.AWS_ACCESS_KEY_ID!,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
          keyId: env.AWS_KMS_KEY_ID!,
        })
      : createKeyPairDataKeys({ privateKey: env.BACKUP_PRIVATE_KEY! }),
  pgRestore: env.PG_RESTORE_PATH?.trim() || 'pg_restore',
  databaseUrl: env.RESTORE_DATABASE_URL!,
  extra: flags as RestoreOption[],
});
console.log('restore finished');
