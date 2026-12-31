import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import {
  bucketCommands,
  DEFAULT_MEDIA_PORT,
  DEV_MEDIA_BUCKETS,
  DEV_MEDIA_CREDENTIALS,
  effectiveValue,
  isLoopbackUrl,
  LOOPBACK_HOSTS,
  mediaEndpoint,
  mediaEnv,
  mediaPort,
  mediaStackRefusal,
  missingBuckets,
} from '../../../scripts/dev-media.mjs';

// `pnpm dev:media` (scripts/dev-media.mjs; P-1294, TRX-1068), tested here because this workspace
// has the test runner. Pure functions: no test starts docker or reads .env.development.

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const example = parseEnv(readFileSync(`${repo}/.env.example`, 'utf8'));

test('.env.example as it is (a fresh .env.development) is accepted', () => {
  assert.equal(mediaStackRefusal({ fileEnv: example, processEnv: {} }), null);
  assert.equal(mediaStackRefusal(), null);
});

test('APP_ENV: unset, blank or local is accepted; anything else is refused by name', () => {
  for (const APP_ENV of [undefined, '', ' ', 'local']) {
    const fileEnv = APP_ENV === undefined ? {} : { APP_ENV };
    assert.equal(mediaStackRefusal({ fileEnv }), null, `APP_ENV=${APP_ENV}`);
  }
  for (const APP_ENV of ['dev', 'demo', 'staging', 'production', 'test', 'Local']) {
    const fromFile = mediaStackRefusal({ fileEnv: { APP_ENV } });
    assert.match(fromFile, /^APP_ENV is not local/);
    assert.ok(!fromFile.includes(` ${APP_ENV}`), 'the value is never repeated');
    assert.match(mediaStackRefusal({ processEnv: { APP_ENV } }), /^APP_ENV/);
  }
});

test('the process environment wins over the file, as Bun --env-file does', () => {
  assert.equal(
    mediaStackRefusal({ fileEnv: { APP_ENV: 'staging' }, processEnv: { APP_ENV: 'local' } }),
    null,
  );
  assert.match(
    mediaStackRefusal({ fileEnv: { APP_ENV: 'local' }, processEnv: { APP_ENV: 'staging' } }),
    /^APP_ENV/,
  );
  // An empty process value still wins (Bun keeps it), so it counts as unset: local.
  assert.equal(
    mediaStackRefusal({ fileEnv: { APP_ENV: 'staging' }, processEnv: { APP_ENV: '' } }),
    null,
  );
  assert.equal(effectiveValue('X', { fileEnv: { X: 'file' }, processEnv: { X: '' } }), '');
  assert.equal(effectiveValue('X', { fileEnv: { X: 'file' }, processEnv: {} }), 'file');
});

test('an R2 account id, in the file or the environment, is refused by name only', () => {
  const account = 'f00dfeedf00dfeedf00dfeedf00dfeed';
  const file = mediaStackRefusal({ fileEnv: { R2_ACCOUNT_ID: account } });
  assert.match(file, /^R2_ACCOUNT_ID is set in \.env\.development/);
  assert.ok(!file.includes(account));
  assert.match(
    mediaStackRefusal({ processEnv: { R2_ACCOUNT_ID: account } }),
    /^R2_ACCOUNT_ID is set in the environment/,
  );
  assert.equal(mediaStackRefusal({ fileEnv: { R2_ACCOUNT_ID: '  ' } }), null);
});

test('an R2 endpoint off this machine is refused by name only; one on it is accepted', () => {
  for (const R2_ENDPOINT of [
    'https://acct.eu.r2.cloudflarestorage.com',
    'http://192.168.1.20:8333',
    'http://10.0.2.2:8333',
    'http://0.0.0.0:8333',
    'not a url',
  ]) {
    const refusal = mediaStackRefusal({ fileEnv: { R2_ENDPOINT } });
    assert.match(refusal, /^R2_ENDPOINT in \.env\.development is not on this machine/);
    assert.ok(!refusal.includes(R2_ENDPOINT));
    assert.match(mediaStackRefusal({ processEnv: { R2_ENDPOINT } }), /^R2_ENDPOINT in the env/);
  }
  for (const R2_ENDPOINT of [
    '',
    'http://localhost:9000',
    'http://127.0.0.1:8333',
    'http://[::1]:1',
  ]) {
    assert.equal(mediaStackRefusal({ fileEnv: { R2_ENDPOINT } }), null, R2_ENDPOINT);
  }
});

test('a database or Redis URL off this machine is refused by name, never by value', () => {
  const hosted = 'postgres://app:synthetic-pass@ep-cool-name.eu-central-1.aws.neon.tech/db';
  for (const name of ['DATABASE_URL', 'WORKER_DATABASE_URL', 'DATABASE_MIGRATION_URL']) {
    const refusal = mediaStackRefusal({ fileEnv: { ...example, [name]: hosted } });
    assert.match(refusal, new RegExp(`^${name} is not on this machine`));
    assert.ok(!refusal.includes('synthetic-pass') && !refusal.includes('neon.tech'));
  }
  assert.match(
    mediaStackRefusal({ processEnv: { REDIS_URL: 'rediss://default:x@eu.upstash.io:6379' } }),
    /^REDIS_URL is not on this machine/,
  );
  assert.match(
    mediaStackRefusal({ processEnv: { DATABASE_URL: 'postgres://a@192.168.1.5/db' } }),
    /^DATABASE_URL/,
  );
  // The process value wins: a local override of a hosted file value is accepted.
  assert.equal(
    mediaStackRefusal({
      fileEnv: { DATABASE_URL: hosted },
      processEnv: { DATABASE_URL: 'postgres://a@127.0.0.1:55432/db' },
    }),
    null,
  );
});

test('SEAWEEDFS_S3_PORT: default 8333, a port number from either source, anything else refused', () => {
  assert.equal(mediaPort(), DEFAULT_MEDIA_PORT);
  assert.equal(mediaPort({ fileEnv: { SEAWEEDFS_S3_PORT: '' } }), 8333);
  assert.equal(mediaPort({ fileEnv: { SEAWEEDFS_S3_PORT: '18333' } }), 18333);
  assert.equal(
    mediaPort({ fileEnv: { SEAWEEDFS_S3_PORT: '1' }, processEnv: { SEAWEEDFS_S3_PORT: '9000' } }),
    9000,
  );
  for (const SEAWEEDFS_S3_PORT of ['0', '65536', 'abc', '80.5']) {
    assert.equal(mediaPort({ processEnv: { SEAWEEDFS_S3_PORT } }), null);
    assert.match(
      mediaStackRefusal({ processEnv: { SEAWEEDFS_S3_PORT } }),
      /^SEAWEEDFS_S3_PORT is not a port number/,
    );
  }
});

test('loopback means localhost, 127.0.0.1 and ::1 only (as packages/db local-logins)', () => {
  assert.deepEqual([...LOOPBACK_HOSTS].sort(), ['127.0.0.1', '::1', '[::1]', 'localhost'].sort());
  const logins = readFileSync(`${repo}/packages/db/src/local-logins.ts`, 'utf8');
  for (const host of LOOPBACK_HOSTS) assert.ok(logins.includes(`'${host}'`), host);
  assert.equal(isLoopbackUrl('http://LOCALHOST:1'), true);
  assert.equal(isLoopbackUrl('http://localhost.example.com'), false);
  assert.equal(isLoopbackUrl(''), false);
});

test('the env map points every bucket and the dev key at the store, and blanks real tokens', () => {
  const env = mediaEnv(18333);
  assert.equal(env.R2_ENDPOINT, 'http://localhost:18333');
  assert.equal(mediaEndpoint(), 'http://localhost:8333');
  assert.equal(mediaEnv().R2_ENDPOINT, 'http://localhost:8333');
  assert.equal(env.R2_ACCESS_KEY_ID, DEV_MEDIA_CREDENTIALS.accessKeyId);
  assert.equal(env.R2_SECRET_ACCESS_KEY, DEV_MEDIA_CREDENTIALS.secretAccessKey);
  for (const name of [
    'R2_ACCOUNT_ID',
    'R2_BACKUPS_ACCESS_KEY_ID',
    'R2_BACKUPS_SECRET_ACCESS_KEY',
    'R2_EVIDENCE_ACCESS_KEY_ID',
    'R2_EVIDENCE_SECRET_ACCESS_KEY',
  ]) {
    assert.equal(env[name], '', name);
  }
  // Every R2_BUCKET_* the apps read, by .env.example; .env.example's names where it has one.
  const bucketVars = Object.keys(example).filter((name) => name.startsWith('R2_BUCKET_'));
  assert.deepEqual(Object.keys(DEV_MEDIA_BUCKETS).sort(), bucketVars.sort());
  for (const name of bucketVars) {
    assert.ok(env[name], name);
    if (example[name]) assert.equal(env[name], example[name], name);
  }
  assert.deepEqual(
    [env.R2_BUCKET_EVIDENCE, env.R2_BUCKET_INVOICES, env.R2_BUCKET_I18N_SNAPSHOTS],
    ['evidence', 'invoice-documents', 'i18n-snapshots'],
  );
  // Every variable set is an R2_* one, which turbo.json passes through to the dev task.
  assert.ok(Object.keys(env).every((name) => name.startsWith('R2_')));
  const turbo = JSON.parse(readFileSync(`${repo}/turbo.json`, 'utf8'));
  assert.deepEqual(turbo.tasks.dev.passThroughEnv, ['R2_*']);
});

test('the dev key is the identity of infra/dev/seaweedfs-s3.json', () => {
  const config = JSON.parse(readFileSync(`${repo}/infra/dev/seaweedfs-s3.json`, 'utf8'));
  assert.deepEqual(config.identities[0].credentials, [
    {
      accessKey: DEV_MEDIA_CREDENTIALS.accessKeyId,
      secretKey: DEV_MEDIA_CREDENTIALS.secretAccessKey,
    },
  ]);
  const compose = readFileSync(`${repo}/docker-compose.yml`, 'utf8');
  assert.match(compose, /profiles: \['media'\]/);
  assert.match(compose, /'127\.0\.0\.1:\$\{SEAWEEDFS_S3_PORT:-8333\}:8333'/);
});

test('bucket commands create every bucket; a listing without one names it', () => {
  const commands = bucketCommands();
  for (const name of Object.values(DEV_MEDIA_BUCKETS)) {
    assert.ok(commands.includes(`s3.bucket.create -name ${name}\n`), name);
  }
  assert.ok(commands.endsWith('s3.bucket.list\n'));
  const listing = [
    'created bucket media-quarantine',
    'error: bucket exports already exists',
    ...Object.values(DEV_MEDIA_BUCKETS)
      .filter((name) => name !== 'evidence')
      .map((name) => `  ${name}\tsize:0\tlogical:0\tchunk:0`),
  ].join('\n');
  assert.deepEqual(missingBuckets(listing), ['evidence']);
  assert.deepEqual(missingBuckets(`${listing}\n  evidence\tsize:0`), []);
  assert.deepEqual(missingBuckets('').length, Object.keys(DEV_MEDIA_BUCKETS).length);
});
