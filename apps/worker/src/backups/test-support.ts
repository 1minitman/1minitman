import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@1minitman/db';
import type { DataKeys } from './data-keys';

/** Test doubles for the backup tests. Never imported by `main.ts`. */

/** Data keys wrapped in memory under a random master key: KMS without the network. */
export const localDataKeys = (): DataKeys & { generated: number } => {
  const master = randomBytes(32);
  const keys = {
    mode: 'kms' as const,
    generated: 0,
    generate: () => {
      keys.generated += 1;
      const key = new Uint8Array(randomBytes(32));
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      const sealed = Buffer.concat([iv, cipher.update(key), cipher.final(), cipher.getAuthTag()]);
      return Promise.resolve({ key, wrapped: new Uint8Array(sealed) });
    },
    unwrap: (wrapped: Uint8Array) => {
      const data = Buffer.from(wrapped);
      const decipher = createDecipheriv('aes-256-gcm', master, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(data.byteLength - 16));
      const key = Buffer.concat([
        decipher.update(data.subarray(12, data.byteLength - 16)),
        decipher.final(),
      ]);
      return Promise.resolve(new Uint8Array(key));
    },
  };
  return keys;
};

/**
 * A stand-in `pg_dump`: prints `(PostgreSQL) <major>` for `--version`, otherwise writes `body`
 * to its standard output and exits with `exitCode`. Each call appends its arguments and whether
 * `PGPASSWORD` was in its environment to `<dir>/calls.log`.
 */
export const fakePgDump = async (options: { major: number; body?: string; exitCode?: number }) => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-pg-dump-'));
  const path = join(dir, 'pg_dump');
  const log = join(dir, 'calls.log');
  await writeFile(
    path,
    [
      '#!/bin/sh',
      `echo "args=$* password=\${PGPASSWORD:+set} user=$PGUSER" >> '${log}'`,
      `if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) ${options.major}.4"; exit 0; fi`,
      `printf '%s' '${options.body ?? 'PGDMP fake dump'}'`,
      `[ ${options.exitCode ?? 0} -ne 0 ] && echo 'pg_dump: error: connection failed' >&2`,
      `exit ${options.exitCode ?? 0}`,
      '',
    ].join('\n'),
  );
  await chmod(path, 0o755);
  return { path, log, dir };
};

/** A database handle whose only query is the server version. */
export const versionOnlyDatabase = (major: number) =>
  ({ sql: () => Promise.resolve([{ major }]) }) as unknown as Database;
