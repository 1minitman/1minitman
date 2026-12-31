// `pnpm dev:media` (P-1294, TRX-1068): the guard and the settings of the local media store. Pure:
// no file, process or network access here, so apps/site/scripts/dev-media.test.mjs covers every
// branch. scripts/dev.mjs reads .env.development and the process environment, asks
// `mediaStackRefusal` first, and starts nothing when it answers.
//
// The store is SeaweedFS (docker-compose.yml, profile `media`), an S3-compatible stand-in for R2
// on this machine only. Its access key is a throwaway dev value (infra/dev/seaweedfs-s3.json);
// an R2 token never goes near it.

/** The host names of this machine, as packages/db/src/local-logins.ts (and the storage package). */
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The S3 port the store publishes on 127.0.0.1 unless SEAWEEDFS_S3_PORT says otherwise. */
export const DEFAULT_MEDIA_PORT = 8333;

/** The identity of infra/dev/seaweedfs-s3.json: fixed, public, for the local store only. */
export const DEV_MEDIA_CREDENTIALS = {
  accessKeyId: 'local-dev-access-key',
  secretAccessKey: 'local-dev-secret-key-not-a-secret',
};

/**
 * Every bucket the API and the worker name, with the local store's bucket. The first five are
 * .env.example's names (and the API's local defaults); the last three are empty in .env.example,
 * which turns their features off, so the store gets names of its own.
 */
export const DEV_MEDIA_BUCKETS = {
  R2_BUCKET_QUARANTINE: 'media-quarantine',
  R2_BUCKET_ORIGINALS: 'media-originals',
  R2_BUCKET_VARIANTS: 'media-variants',
  R2_BUCKET_EXPORTS: 'exports',
  R2_BUCKET_BACKUPS: 'backups',
  R2_BUCKET_EVIDENCE: 'evidence',
  R2_BUCKET_INVOICES: 'invoice-documents',
  R2_BUCKET_I18N_SNAPSHOTS: 'i18n-snapshots',
};

/**
 * Tokens of their own (backups, evidence) are blanked in the apps' environment: unset, the
 * backups job is skipped and evidence uses the dev key above. A real token in .env.development is
 * never sent to the local store. Blank wins over the file: Bun's --env-file keeps a variable the
 * process already has, even an empty one.
 */
const BLANKED = [
  'R2_ACCOUNT_ID',
  'R2_BACKUPS_ACCESS_KEY_ID',
  'R2_BACKUPS_SECRET_ACCESS_KEY',
  'R2_EVIDENCE_ACCESS_KEY_ID',
  'R2_EVIDENCE_SECRET_ACCESS_KEY',
];

/** The connection settings that must point at this machine before the store is started. */
export const LOCAL_SERVICE_URLS = [
  'DATABASE_URL',
  'ADMIN_DATABASE_URL',
  'WORKER_DATABASE_URL',
  'QUEUE_DATABASE_URL',
  'BACKUP_DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'REDIS_URL',
];

/** True when `url` parses and its host is this machine. */
export const isLoopbackUrl = (url) => {
  if (!URL.canParse(url)) return false;
  return LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase());
};

/**
 * The value the apps will see: the process environment wins over .env.development (Bun's
 * --env-file never replaces a variable the process has, even an empty one), as for `pnpm dev`.
 */
export const effectiveValue = (name, { fileEnv = {}, processEnv = {} } = {}) =>
  Object.hasOwn(processEnv, name) ? processEnv[name] : fileEnv[name];

/** The store's port: SEAWEEDFS_S3_PORT (process, then .env.development), else 8333. */
export const mediaPort = (sources = {}) => {
  const raw = effectiveValue('SEAWEEDFS_S3_PORT', sources)?.trim();
  if (!raw) return DEFAULT_MEDIA_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/**
 * Why the local media store must not start, or `null` when it may. Each message names the
 * variable and never its value (a URL can carry a password). Local means APP_ENV unset or
 * `local`, no R2 account, R2_ENDPOINT empty or on this machine, and every database and Redis URL
 * on this machine. Loopback only: a LAN address (or the Android emulator's 10.0.2.2) is refused.
 */
export const mediaStackRefusal = ({ fileEnv = {}, processEnv = {} } = {}) => {
  const sources = { fileEnv, processEnv };
  const appEnv = effectiveValue('APP_ENV', sources)?.trim() || 'local';
  if (appEnv !== 'local') {
    return 'APP_ENV is not local: the local media store is for this machine only.';
  }
  for (const [where, env] of [
    ['.env.development', fileEnv],
    ['the environment', processEnv],
  ]) {
    if (env.R2_ACCOUNT_ID?.trim()) {
      return `R2_ACCOUNT_ID is set in ${where}: that is a Cloudflare R2 setting. Empty it to use the local media store.`;
    }
    const endpoint = env.R2_ENDPOINT?.trim();
    if (endpoint && !isLoopbackUrl(endpoint)) {
      return `R2_ENDPOINT in ${where} is not on this machine. Empty it to use the local media store.`;
    }
  }
  for (const name of LOCAL_SERVICE_URLS) {
    const url = effectiveValue(name, sources)?.trim();
    if (url && !isLoopbackUrl(url)) {
      return `${name} is not on this machine (localhost, 127.0.0.1 or ::1): the local media store runs only beside local services.`;
    }
  }
  if (mediaPort(sources) === null) {
    return 'SEAWEEDFS_S3_PORT is not a port number (1-65535).';
  }
  return null;
};

/** The endpoint the API and the worker sign for: the store's published port on this machine. */
export const mediaEndpoint = (port = DEFAULT_MEDIA_PORT) => `http://localhost:${port}`;

/** The variables scripts/dev.mjs adds to the apps' environment, over .env.development. */
export const mediaEnv = (port = DEFAULT_MEDIA_PORT) => ({
  ...Object.fromEntries(BLANKED.map((name) => [name, ''])),
  R2_ENDPOINT: mediaEndpoint(port),
  R2_ACCESS_KEY_ID: DEV_MEDIA_CREDENTIALS.accessKeyId,
  R2_SECRET_ACCESS_KEY: DEV_MEDIA_CREDENTIALS.secretAccessKey,
  ...DEV_MEDIA_BUCKETS,
});

/** `weed shell` input that creates every bucket (an existing one is reported and kept). */
export const bucketCommands = () =>
  `${Object.values(DEV_MEDIA_BUCKETS)
    .map((name) => `s3.bucket.create -name ${name}`)
    .join('\n')}\ns3.bucket.list\n`;

/** The buckets `s3.bucket.list` output lacks; `weed shell` exits 0 even when a command failed. */
export const missingBuckets = (listing) => {
  const present = new Set(
    listing
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean),
  );
  return Object.values(DEV_MEDIA_BUCKETS).filter((name) => !present.has(name));
};
