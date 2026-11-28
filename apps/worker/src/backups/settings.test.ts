import { expect, test } from 'bun:test';
import { backupSettingsFromEnv, backupSettingsFromProcess } from './settings';

const full = {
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
  const settings = backupSettingsFromEnv({ R2_BACKUPS_SECRET_ACCESS_KEY: 'only-this' });
  expect(settings).toEqual({
    ok: false,
    missing: [
      'BACKUP_DATABASE_URL',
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

test('uses the backups credentials, the account endpoint and the default bucket', () => {
  const settings = backupSettingsFromEnv(full);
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
    WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
    QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
    ...full,
    AWS_KMS_KEY_ID: '  ',
  });
  expect(settings).toEqual({ ok: false, missing: ['AWS_KMS_KEY_ID'] });
});
