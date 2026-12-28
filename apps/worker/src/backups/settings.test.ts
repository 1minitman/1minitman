import { expect, test } from 'bun:test';
import { loadEnv } from '../config/env';
import { hostedWorkerSettings } from '../config/hosted-env.test-support';
import { generateKeyPairText } from './data-keys';
import {
  backupKeyMode,
  backupSettingsForRun,
  backupSettingsFromEnv,
  backupSettingsFromProcess,
} from './settings';

const full = {
  BACKUP_ENCRYPTION: 'kms' as const,
  BACKUP_DATABASE_URL: 'postgres://backup@localhost:5432/db',
  R2_ACCOUNT_ID: 'account',
  R2_BACKUPS_ACCESS_KEY_ID: 'key-id',
  R2_BACKUPS_SECRET_ACCESS_KEY: 'backup-secret-not-real',
  AWS_REGION: 'eu-west-1',
  AWS_ACCESS_KEY_ID: 'aws-id',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-not-real',
  AWS_KMS_KEY_ID: 'arn:aws:kms:eu-west-1:000000000000:key/test',
};

test('names every missing setting, never a value', () => {
  const settings = backupSettingsFromEnv({
    BACKUP_ENCRYPTION: 'kms',
    R2_BACKUPS_SECRET_ACCESS_KEY: 'only-this',
  });
  expect(settings).toEqual({
    ok: false,
    missing: [
      'BACKUP_DATABASE_URL',
      // No APP_ENV: not a local machine, so no default bucket name (P-0532).
      'R2_BUCKET_BACKUPS',
      'R2_ACCOUNT_ID',
      'R2_BACKUPS_ACCESS_KEY_ID',
      'AWS_REGION',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_KMS_KEY_ID',
    ],
  });
  expect(JSON.stringify(settings)).not.toContain('only-this');
});

test('uses the backups credentials, the account endpoint and the default bucket on a local machine', () => {
  const settings = backupSettingsFromEnv({ ...full, APP_ENV: 'local' });
  if (!settings.ok) throw new Error('expected settings');
  expect(settings.runtime.pgDump).toBe('pg_dump');
  expect(settings.runtime.target).toEqual({
    endpoint: 'https://account.r2.cloudflarestorage.com',
    credentials: {
      accessKeyId: 'key-id',
      secretAccessKey: 'backup-secret-not-real',
      region: 'auto',
    },
    bucket: 'backups',
  });
});

test('R2_ENDPOINT, the bucket name and PG_DUMP_PATH override the defaults', () => {
  const settings = backupSettingsFromEnv({
    ...full,
    R2_ACCOUNT_ID: undefined,
    R2_ENDPOINT: 'https://eu.example.invalid',
    R2_BUCKET_BACKUPS: 'backups-staging',
    PG_DUMP_PATH: '/usr/lib/postgresql/16/bin/pg_dump',
  });
  if (!settings.ok) throw new Error('expected settings');
  expect(settings.runtime.target.endpoint).toBe('https://eu.example.invalid');
  expect(settings.runtime.target.bucket).toBe('backups-staging');
  expect(settings.runtime.pgDump).toBe('/usr/lib/postgresql/16/bin/pg_dump');
});

test('reads the validated process environment (here an explicit one)', () => {
  const settings = backupSettingsFromProcess({
    APP_ENV: 'local',
    WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
    QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
    ...full,
    AWS_KMS_KEY_ID: '  ',
  });
  expect(settings).toEqual({ ok: false, missing: ['AWS_KMS_KEY_ID'] });
});

test("the job's reader is this process's settings with the run's KMS timeout (P-1005)", () => {
  const timeouts = { kmsTimeoutMs: 1234 };
  // The same outcome either way: the settings, or the same refusal of an invalid environment.
  const outcome = (read: () => unknown) => {
    try {
      return { value: read() };
    } catch (error) {
      return { error: String(error) };
    }
  };
  expect(outcome(() => backupSettingsForRun(timeouts))).toEqual(
    outcome(() => backupSettingsFromProcess(process.env, timeouts)),
  );
});

const keyPair = generateKeyPairText();
const named = { R2_BUCKET_BACKUPS: 'staging-backups' };
const storage = {
  BACKUP_DATABASE_URL: full.BACKUP_DATABASE_URL,
  R2_ACCOUNT_ID: full.R2_ACCOUNT_ID,
  R2_BACKUPS_ACCESS_KEY_ID: full.R2_BACKUPS_ACCESS_KEY_ID,
  R2_BACKUPS_SECRET_ACCESS_KEY: full.R2_BACKUPS_SECRET_ACCESS_KEY,
  ...named,
};

test('outside local a missing bucket name is missing, never a default (P-0532)', () => {
  const { R2_BUCKET_BACKUPS: _named, ...unnamed } = storage;
  for (const APP_ENV of ['dev', 'demo', 'staging'] as const) {
    expect(
      backupSettingsFromEnv({ APP_ENV, ...unnamed, BACKUP_PUBLIC_KEY: keyPair.publicKey }),
    ).toEqual({ ok: false, missing: ['R2_BUCKET_BACKUPS'] });
  }
  const local = backupSettingsFromEnv({
    APP_ENV: 'local',
    ...unnamed,
    BACKUP_PUBLIC_KEY: keyPair.publicKey,
  });
  if (!local.ok) throw new Error('expected settings');
  expect(local.runtime.target.bucket).toBe('backups');
});

test('outside production the key pair is the default and needs no AWS setting', async () => {
  for (const APP_ENV of [undefined, 'local', 'staging'] as const) {
    expect(backupSettingsFromEnv({ APP_ENV, ...storage })).toEqual({
      ok: false,
      missing: ['BACKUP_PUBLIC_KEY'],
    });
    const settings = backupSettingsFromEnv({
      APP_ENV,
      ...storage,
      BACKUP_PUBLIC_KEY: keyPair.publicKey,
    });
    if (!settings.ok) throw new Error('expected settings');
    expect(settings.runtime.dataKeys.mode).toBe('keypair');
    // The worker is given the public key only: it can seal, never open.
    const { wrapped } = await settings.runtime.dataKeys.generate();
    await expect(settings.runtime.dataKeys.unwrap(wrapped)).rejects.toThrow('BACKUP_PRIVATE_KEY');
  }
  const kms = backupSettingsFromEnv({ ...full, ...named, APP_ENV: 'staging' });
  if (!kms.ok) throw new Error('expected settings');
  expect(kms.runtime.dataKeys.mode).toBe('kms');
});

test('production accepts kms only, and kms is its default', () => {
  expect(backupKeyMode('production', undefined)).toEqual({ ok: true, mode: 'kms' });
  expect(backupKeyMode('production', 'kms')).toEqual({ ok: true, mode: 'kms' });
  expect(backupKeyMode('staging', undefined)).toEqual({ ok: true, mode: 'keypair' });
  const refused = backupSettingsFromEnv({
    ...storage,
    APP_ENV: 'production',
    BACKUP_ENCRYPTION: 'keypair',
    BACKUP_PUBLIC_KEY: keyPair.publicKey,
  });
  expect(refused).toEqual({
    ok: false,
    refused:
      'BACKUP_ENCRYPTION must be kms in production: production backups use a KMS data key (TRX-011)',
  });
  expect(JSON.stringify(refused)).not.toContain(keyPair.publicKey);
  // Empty in production means kms, so the AWS settings are what is missing.
  expect(
    backupSettingsFromEnv({
      ...storage,
      APP_ENV: 'production',
      BACKUP_PUBLIC_KEY: keyPair.publicKey,
    }),
  ).toEqual({
    ok: false,
    missing: ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_KMS_KEY_ID'],
  });
  const accepted = backupSettingsFromEnv({ ...full, ...named, APP_ENV: 'production' });
  if (!accepted.ok) throw new Error('expected settings');
  expect(accepted.runtime.dataKeys.mode).toBe('kms');
});

test('a public key that does not parse is refused without echoing it', () => {
  const settings = backupSettingsFromEnv({ ...storage, BACKUP_PUBLIC_KEY: 'bm90LWEta2V5' });
  expect(settings).toEqual({
    ok: false,
    refused: 'BACKUP_PUBLIC_KEY is not an X25519 key (base64 of 32 bytes, or PEM)',
  });
});

test('the worker refuses to start in production with the key pair or a private key', () => {
  const base = {
    APP_ENV: 'local',
    WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
    QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
  };
  expect(() => loadEnv({ ...base, APP_ENV: 'production', BACKUP_ENCRYPTION: 'keypair' })).toThrow(
    'BACKUP_ENCRYPTION: production backups use a KMS data key',
  );
  expect(() =>
    loadEnv({
      ...base,
      ...hostedWorkerSettings('staging'),
      APP_ENV: 'staging',
      BACKUP_PRIVATE_KEY: 'anything',
    }),
  ).toThrow('BACKUP_PRIVATE_KEY: never set on a worker host');
  expect(() => loadEnv({ ...base, BACKUP_ENCRYPTION: 'aws' })).toThrow('BACKUP_ENCRYPTION');
  // A production worker also needs its mail settings (MOD-11-followup-field-cipher) and, since
  // P-1162, every other hosted setting.
  const mail = {
    ...hostedWorkerSettings('production'),
    RESEND_API_KEY: 're_synthetic',
    EMAIL_FROM: '1minitman <no-reply@example.test>',
    ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
    PUBLIC_SITE_URL: 'https://www.example.test',
    REDIS_URL: 'rediss://default:synthetic@redis.example.test:6379',
    ERASURE_LOG_HMAC_KEY: 'k'.repeat(32), // P-1132
  };
  expect(
    loadEnv({ ...base, ...mail, APP_ENV: 'production', BACKUP_ENCRYPTION: 'kms' })
      .BACKUP_ENCRYPTION,
  ).toBe('kms');
  expect(
    loadEnv({ ...base, ...mail, APP_ENV: 'production', BACKUP_ENCRYPTION: ' ' }).BACKUP_ENCRYPTION,
  ).toBe(undefined);
  expect(loadEnv({ ...base, BACKUP_PRIVATE_KEY: 'local-throwaway' }).APP_ENV).toBe('local');
});
