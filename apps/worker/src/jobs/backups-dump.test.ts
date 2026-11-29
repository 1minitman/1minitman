import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import { startLocalS3 } from '@1minitman/storage/testing';
import {
  createKeyPairDataKeys,
  generateKeyPairText,
  PrivateKeyMissingError,
} from '../backups/data-keys';
import { decryptStream, ENVELOPE_MAGIC, unwrapWith } from '../backups/envelope';
import type { BackupSettings } from '../backups/settings';
import { fakePgDump, localDataKeys, versionOnlyDatabase } from '../backups/test-support';
import type { JobContext } from '../platform/job';
import { recordingLogger } from '../platform/test-support';
import { createBackupsDump, dailyKey, monthlyKey } from './backups-dump';

// The job with a stand-in pg_dump and the local R2 stand-in: keys, the monthly copy, idempotent
// reruns, encryption, and every refusal. The real dump and restore are in the integration test.
const s3 = startLocalS3();
const dirs: string[] = [];
afterAll(async () => {
  await s3.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
beforeEach(() => s3.objects.clear());

const password = 'dump-password-not-real';
const setup = async (options: { major?: number; exitCode?: number; body?: string } = {}) => {
  const fake = await fakePgDump({ major: options.major ?? 16, ...options });
  dirs.push(fake.dir);
  const dataKeys = localDataKeys();
  const settings: BackupSettings = {
    ok: true,
    runtime: {
      databaseUrl: `postgres://minitman_backup:${password}@localhost:5432/minitman`,
      pgDump: fake.path,
      target: {
        endpoint: s3.endpoint,
        credentials: { ...s3.credentials, region: 'auto' },
        bucket: 'backups',
      },
      dataKeys,
    },
  };
  return { fake, dataKeys, settings };
};
const context = (): JobContext & { logger: ReturnType<typeof recordingLogger> } => ({
  database: versionOnlyDatabase(16),
  logger: recordingLogger(),
});
const run = (settings: BackupSettings, now: string, appEnv = 'staging', ctx = context()) =>
  createBackupsDump({ settings: () => settings, appEnv, now: () => new Date(now) }).handle({}, ctx);
const stored = (key: string) => s3.objects.get(`backups/${key}`);
const collect = async (source: AsyncIterable<Uint8Array>) => {
  const out: Uint8Array[] = [];
  for await (const part of source) out.push(part);
  return Buffer.concat(out);
};

describe('backups.dump', () => {
  test('stores an encrypted daily dump and, first in the month, the monthly copy', async () => {
    const { settings, dataKeys, fake } = await setup({ body: 'PGDMP nightly' });
    await run(settings, '2026-12-01T02:00:00Z');
    const daily = stored('daily/2026-12-01.pgdump.enc');
    const monthly = stored('monthly/2026-12.pgdump.enc');
    expect(daily && monthly).toBeTruthy();
    expect(Buffer.from(daily!.body.subarray(0, 8))).toEqual(Buffer.from(ENVELOPE_MAGIC));
    expect(Buffer.from(daily!.body).includes(Buffer.from('PGDMP'))).toBe(false);
    const plain: Uint8Array[] = [];
    for await (const part of decryptStream([daily!.body], unwrapWith(dataKeys))) plain.push(part);
    expect(Buffer.concat(plain).toString()).toBe('PGDMP nightly');

    // pg_dump got the connection from its environment: the password is never an argument.
    const calls = await readFile(fake.log, 'utf8');
    expect(calls).toContain(
      'args=--format=custom --no-password --exclude-schema=pgboss password=set user=minitman_backup',
    );
    expect(calls).not.toContain(password);
  });

  test('a rerun the same day replaces that day and keeps the monthly copy', async () => {
    const { settings } = await setup();
    await run(settings, '2026-12-01T02:00:00Z');
    const first = {
      daily: stored('daily/2026-12-01.pgdump.enc')!.etag,
      monthly: stored('monthly/2026-12.pgdump.enc')!.etag,
    };
    await run(settings, '2026-12-01T09:30:00Z');
    await run(settings, '2026-12-02T02:00:00Z');
    expect(stored('daily/2026-12-01.pgdump.enc')!.etag).not.toBe(first.daily);
    expect(stored('monthly/2026-12.pgdump.enc')!.etag).toBe(first.monthly);
    expect([...s3.objects.keys()].sort()).toEqual([
      'backups/daily/2026-12-01.pgdump.enc',
      'backups/daily/2026-12-02.pgdump.enc',
      'backups/monthly/2026-12.pgdump.enc',
    ]);
  });

  test('the key layout is by UTC day and month', () => {
    const at = new Date('2026-12-31T23:59:59Z');
    expect(dailyKey(at)).toBe('daily/2026-12-31.pgdump.enc');
    expect(monthlyKey(at)).toBe('monthly/2026-12.pgdump.enc');
  });

  test('refuses a pg_dump of another major version before dumping anything', async () => {
    const { settings, dataKeys } = await setup({ major: 15 });
    await expect(run(settings, '2026-12-01T02:00:00Z')).rejects.toThrow(
      'is PostgreSQL 15 but the server is 16',
    );
    expect(dataKeys.generated).toBe(0);
    expect(s3.objects.size).toBe(0);
  });

  test('a failing pg_dump fails the job with its error and stores nothing', async () => {
    const { settings } = await setup({ exitCode: 1 });
    await expect(run(settings, '2026-12-01T02:00:00Z')).rejects.toThrow(
      'exited with 1: pg_dump: error: connection failed',
    );
    expect(s3.objects.size).toBe(0);
  });

  test('a missing pg_dump fails with a clear error', async () => {
    const { settings } = await setup();
    if (!settings.ok) throw new Error('expected settings');
    settings.runtime.pgDump = '/nonexistent/pg_dump';
    await expect(run(settings, '2026-12-01T02:00:00Z')).rejects.toThrow('was not found');
  });

  test('without settings it is skipped in local and fails elsewhere, naming what is missing', async () => {
    const missing: BackupSettings = {
      ok: false,
      missing: ['BACKUP_DATABASE_URL', 'AWS_KMS_KEY_ID'],
    };
    const ctx = context();
    await run(missing, '2026-12-01T02:00:00Z', 'local', ctx);
    expect(ctx.logger.lines).toContainEqual({
      level: 'warn',
      message: 'backups.dump skipped: not configured',
      fields: { missing: ['BACKUP_DATABASE_URL', 'AWS_KMS_KEY_ID'] },
    });
    await expect(run(missing, '2026-12-01T02:00:00Z', 'staging')).rejects.toThrow(
      'backups.dump is not configured: set BACKUP_DATABASE_URL, AWS_KMS_KEY_ID',
    );
    expect(s3.objects.size).toBe(0);
  });

  test('refused settings fail the job in every environment, local included', async () => {
    const refused: BackupSettings = { ok: false, refused: 'BACKUP_ENCRYPTION must be kms' };
    for (const appEnv of ['local', 'staging', 'production']) {
      await expect(run(refused, '2026-12-01T02:00:00Z', appEnv)).rejects.toThrow(
        'backups.dump is refused: BACKUP_ENCRYPTION must be kms',
      );
    }
    expect(s3.objects.size).toBe(0);
  });

  test('in keypair mode the worker seals with the public key; only the private key opens it', async () => {
    const { settings } = await setup({ body: 'PGDMP sealed to a key pair' });
    if (!settings.ok) throw new Error('expected settings');
    const pair = generateKeyPairText();
    settings.runtime.dataKeys = createKeyPairDataKeys({ publicKey: pair.publicKey });
    const ctx = context();
    await run(settings, '2026-12-01T02:00:00Z', 'staging', ctx);
    // The log names the key pair (public), so a wrong BACKUP_PUBLIC_KEY shows before a restore.
    const line = ctx.logger.lines.find((l) => l.message === 'database dump stored');
    expect(line?.fields).toMatchObject({ keyMode: 'keypair', keyId: pair.keyId });
    expect(JSON.stringify(ctx.logger.lines)).not.toContain(pair.publicKey);
    expect(JSON.stringify(ctx.logger.lines)).not.toContain(pair.privateKey);
    const daily = stored('daily/2026-12-01.pgdump.enc')!.body;
    await expect(
      collect(decryptStream([daily], unwrapWith(settings.runtime.dataKeys))),
    ).rejects.toBeInstanceOf(PrivateKeyMissingError);
    const restore = createKeyPairDataKeys({ privateKey: pair.privateKey });
    expect((await collect(decryptStream([daily], unwrapWith(restore)))).toString()).toBe(
      'PGDMP sealed to a key pair',
    );
  });
});
