import { createR2Storage, r2ConfigFromEnv } from '../platform/storage';
import { runStagingSmoke } from './staging-smoke/checks';

// Staging smoke check (MOD-00-OPS-02): `/ready` through Cloudflare, a fresh worker heartbeat on the
// deployed commit (P-1153, up to 3 min), refusal at the origin, and the three presign refusals on
// staging R2. Run by the owner or by CD (MOD-00-OPS-03) after a deploy:
//
//   STAGING_API_URL=https://<staging api host> \
//   STAGING_ORIGIN_URL=<terraform output api_origin_url> \
//   R2_ACCOUNT_ID=… R2_ENDPOINT=<terraform output r2_endpoint> \
//   R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET_QUARANTINE=staging-media-quarantine \
//   pnpm smoke:staging
//
// The worker must report SMOKE_EXPECTED_VERSION, else GITHUB_SHA (set in CD); with neither, any
// fresh heartbeat passes, which suits a manual run.
// Values come from the shell (the staging media token from the password manager), never a file.
// It writes and deletes a few 1 KiB objects under `smoke/` in the quarantine bucket.

const env = process.env;
const missing = ['STAGING_API_URL', 'STAGING_ORIGIN_URL', 'R2_BUCKET_QUARANTINE'].filter(
  (name) => !env[name]?.trim(),
);
if (missing.length > 0) {
  console.error(`staging smoke: set ${missing.join(', ')} (infra/README.md, "Smoke check")`);
  process.exit(2);
}

const r2 = r2ConfigFromEnv({
  R2_ACCOUNT_ID: env.R2_ACCOUNT_ID ?? '',
  R2_ENDPOINT: env.R2_ENDPOINT ?? '',
  R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID ?? '',
  R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY ?? '',
  R2_BUCKET_QUARANTINE: env.R2_BUCKET_QUARANTINE ?? '',
  // Only quarantine is touched; the others are never called.
  R2_BUCKET_ORIGINALS: 'unused',
  R2_BUCKET_VARIANTS: 'unused',
  R2_BUCKET_EXPORTS: 'unused',
  R2_BUCKET_BACKUPS: 'unused',
});

const results = await runStagingSmoke({
  apiUrl: env.STAGING_API_URL ?? '',
  originUrl: env.STAGING_ORIGIN_URL ?? '',
  storage: createR2Storage(r2),
  expectedVersion: env.SMOKE_EXPECTED_VERSION ?? env.GITHUB_SHA,
});

for (const { name, ok, detail } of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
}
const failures = results.filter((r) => !r.ok).length;
console.log(failures === 0 ? 'staging smoke: all passed' : `staging smoke: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
