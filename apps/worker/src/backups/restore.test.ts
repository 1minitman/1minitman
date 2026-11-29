import { afterAll, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createKeyPairDataKeys,
  type DataKeys,
  generateKeyPairText,
  KeyPairError,
} from './data-keys';
import { encryptStream, EnvelopeError, KeyModeMismatchError } from './envelope';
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
const sealedDump = async (plain: string, keys: DataKeys = localDataKeys()) => {
  const { key, wrapped } = await keys.generate();
  const parts: Uint8Array[] = [];
  const source = [new TextEncoder().encode(plain)];
  for await (const part of encryptStream(source, key, { mode: keys.mode, bytes: wrapped }, 16)) {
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

test('a key-pair dump restores with the private key; a wrong or absent private key fails cleanly', async () => {
  const pair = generateKeyPairText();
  const worker = createKeyPairDataKeys({ publicKey: pair.publicKey });
  const { sealed } = await sealedDump('PGDMP sealed before production', worker);

  const fake = await fakePgRestore();
  await restoreDump({
    source: [sealed],
    dataKeys: createKeyPairDataKeys({ privateKey: pair.privateKey }),
    pgRestore: fake.path,
    databaseUrl: url,
  });
  expect(await readFile(join(fake.dir, 'stdin'), 'utf8')).toBe('PGDMP sealed before production');

  const wrong = await fakePgRestore();
  await expect(
    restoreDump({
      source: [sealed],
      dataKeys: createKeyPairDataKeys({ privateKey: generateKeyPairText().privateKey }),
      pgRestore: wrong.path,
      databaseUrl: url,
    }),
  ).rejects.toBeInstanceOf(KeyPairError);
  // pg_restore was stopped before it saw a byte (it may not have opened its output at all).
  expect(await readFile(join(wrong.dir, 'stdin'), 'utf8').catch(() => '')).toBe('');

  await expect(
    restoreDump({
      source: [sealed],
      dataKeys: worker,
      pgRestore: (await fakePgRestore()).path,
      databaseUrl: url,
    }),
  ).rejects.toThrow('needs BACKUP_PRIVATE_KEY');
});

test('a dump of one key mode is refused by a restore given the other', async () => {
  const pair = generateKeyPairText();
  const { sealed: kmsDump } = await sealedDump('PGDMP kms');
  const fake = await fakePgRestore();
  await expect(
    restoreDump({
      source: [kmsDump],
      dataKeys: createKeyPairDataKeys({ privateKey: pair.privateKey }),
      pgRestore: fake.path,
      databaseUrl: url,
    }),
  ).rejects.toBeInstanceOf(KeyModeMismatchError);
  const { sealed: pairDump } = await sealedDump(
    'PGDMP keypair',
    createKeyPairDataKeys({ publicKey: pair.publicKey }),
  );
  await expect(
    restoreDump({
      source: [pairDump],
      dataKeys: localDataKeys(),
      pgRestore: fake.path,
      databaseUrl: url,
    }),
  ).rejects.toThrow(
    "the dump's data key was wrapped in keypair mode; this restore has kms data keys",
  );
});
