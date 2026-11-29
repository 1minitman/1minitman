import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { DataKeys } from './data-keys';
import { encryptStream } from './envelope';
import { childEnv, connectionEnv, finished, spawnTool } from './postgres-tools';

/**
 * `pg_dump` arguments. Custom format (compressed, restorable table by table with `pg_restore`).
 * The pg-boss schema is left out: it is queue state the backup login may not read, and pg-boss
 * recreates its tables at start.
 */
export const PG_DUMP_ARGS = ['--format=custom', '--no-password', '--exclude-schema=pgboss'];

const handledLater = () => undefined;

export interface EncryptedDump {
  /** Hex SHA-256 of the encrypted file, signed into the upload. */
  sha256: string;
  bytes: number;
}

/**
 * Streams `pg_dump` through the envelope into `path`: the dump is never held in memory and never
 * touches the disk unencrypted. The data key is zeroed once the dump is sealed.
 */
export const dumpEncrypted = async (options: {
  pgDump: string;
  databaseUrl: string;
  dataKeys: DataKeys;
  path: string;
  signal?: AbortSignal;
}): Promise<EncryptedDump> => {
  const env = childEnv(connectionEnv(options.databaseUrl));
  const { key, wrapped } = await options.dataKeys.generate();
  const hash = createHash('sha256');
  let bytes = 0;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(options.path, 'wx', 0o600);
    const child = spawnTool(options.pgDump, PG_DUMP_ARGS, env, { signal: options.signal });
    const done = finished(options.pgDump, child, env);
    // Awaited below; marked handled now, so an early exit is not an unhandled rejection.
    done.catch(handledLater);
    try {
      for await (const sealed of encryptStream(child.stdout, key, {
        mode: options.dataKeys.mode,
        bytes: wrapped,
      })) {
        hash.update(sealed);
        bytes += sealed.byteLength;
        await file.write(sealed);
      }
    } finally {
      // An exit code that is not zero wins over a stream error, since it says why.
      await done;
    }
    await file.sync();
  } finally {
    key.fill(0);
    await file?.close();
  }
  return { sha256: hash.digest('hex'), bytes };
};
