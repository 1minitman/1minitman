import { afterAll, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptStream, EnvelopeError } from './envelope';
import { restoreDump } from './restore';
import { localDataKeys } from './test-support';

// restoreDump with a stand-in pg_restore that copies its standard input to a file: the dump
// arrives decrypted on stdin, the password only in the environment. The real pg_restore runs in
// the end-to-end test (jobs/backups-dump.integration.test.ts).
const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const fakePgRestore = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fake-pg-restore-'));
  dirs.push(dir);
  const path = join(dir, 'pg_restore');
  await writeFile(
    path,
    `#!/bin/sh\necho "args=$* password=\${PGPASSWORD:+set}" > '${dir}/args'\ncat > '${dir}/stdin'\n`,
  );
  await chmod(path, 0o755);
  return { path, dir };
};
const sealedDump = async (plain: string) => {
  const keys = localDataKeys();
  const { key, wrapped } = await keys.generate();
  const parts: Uint8Array[] = [];
  for await (const part of encryptStream([new TextEncoder().encode(plain)], key, wrapped, 16)) {
    parts.push(part);
  }
  return { keys, sealed: Buffer.concat(parts) };
};
const url = 'postgres://owner:restore-password-not-real@localhost:5432/restore_target';

test('streams the decrypted dump into pg_restore with the connection in its environment', async () => {
  const fake = await fakePgRestore();
  const { keys, sealed } = await sealedDump('PGDMP restored archive bytes');
  await restoreDump({
    source: [sealed],
    dataKeys: keys,
    pgRestore: fake.path,
    databaseUrl: url,
    extra: ['--no-owner'],
  });
  expect(await readFile(join(fake.dir, 'stdin'), 'utf8')).toBe('PGDMP restored archive bytes');
  const args = await readFile(join(fake.dir, 'args'), 'utf8');
  expect(args.trim()).toBe(
    'args=--exit-on-error --no-password --dbname=restore_target --no-owner password=set',
  );
});

test('an altered dump is refused and pg_restore is stopped', async () => {
  const fake = await fakePgRestore();
  const { keys, sealed } = await sealedDump('PGDMP '.repeat(20));
  sealed[sealed.byteLength - 1]! ^= 1;
  await expect(
    restoreDump({ source: [sealed], dataKeys: keys, pgRestore: fake.path, databaseUrl: url }),
  ).rejects.toBeInstanceOf(EnvelopeError);
});
