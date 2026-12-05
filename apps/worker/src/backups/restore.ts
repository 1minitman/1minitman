import type { DataKeys } from './data-keys';
import { decryptStream, unwrapWith } from './envelope';
import { childEnv, connectionEnv, finished, spawnTool } from './postgres-tools';

/** Options a restore may add to `pg_restore` (the runbook picks them per target). */
export const RESTORE_OPTIONS = ['--no-owner', '--no-privileges', '--single-transaction'] as const;
export type RestoreOption = (typeof RESTORE_OPTIONS)[number];

/** Clean-up after a failure must not hide the failure itself. */
const ignore = () => undefined;

/**
 * Decrypts an encrypted dump and streams it into `pg_restore` on `databaseUrl` (an empty
 * database). `dataKeys` must be of the mode recorded in the dump's header (KMS for a production
 * dump, the key pair's private key before production); the other mode is refused before any key
 * is unwrapped and before `pg_restore` sees a byte. The plaintext dump goes from memory to the child's standard input and never to disk.
 * Used by the restore test and by `src/cli/restore-dump.ts` (the restore runbook).
 */
export const restoreDump = async (options: {
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  dataKeys: DataKeys;
  pgRestore: string;
  databaseUrl: string;
  extra?: readonly RestoreOption[];
  signal?: AbortSignal;
}) => {
  const connection = connectionEnv(options.databaseUrl);
  const env = childEnv(connection);
  const args = [
    '--exit-on-error',
    '--no-password',
    `--dbname=${connection.PGDATABASE}`,
    ...(options.extra ?? []),
  ];
  const child = spawnTool(options.pgRestore, args, env, { stdin: 'pipe', signal: options.signal });
  const done = finished(options.pgRestore, child, env);
  // Awaited below; marked handled now, so an early exit is not an unhandled rejection.
  done.catch(ignore);
  const stdin = child.stdin;
  if (!stdin || typeof stdin === 'number') throw new Error('pg_restore has no standard input');
  try {
    for await (const plain of decryptStream(options.source, unwrapWith(options.dataKeys))) {
      await stdin.write(plain);
      await stdin.flush();
    }
  } catch (error) {
    child.kill();
    await done.catch(ignore);
    throw error;
  } finally {
    await Promise.resolve(stdin.end()).catch(ignore);
  }
  await done;
};
