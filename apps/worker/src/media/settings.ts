import type { ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';

// Where media is read and written (MOD-04-WRK-01, shared with WRK-02's purge; [TR §4.3]): uploads
// in `media-quarantine`, processed renditions in `media-variants`, and `media-originals`. Private buckets; the API signs short-lived reads.

export interface MediaTargets {
  quarantine: ObjectTarget;
  originals: ObjectTarget;
  variants: ObjectTarget;
}

/**
 * P-1055 (TRX-831; P-1052 M11): where evidence is read and its clean copy written, with the
 * evidence token (`R2_EVIDENCE_*`) when one is set; absent, the media targets are used.
 */
export type EvidenceTargets = Pick<MediaTargets, 'quarantine' | 'originals'>;

export type MediaStorage =
  | { ok: true; targets: MediaTargets; evidence?: EvidenceTargets }
  | { ok: false; missing: string[] };

type MediaEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_ACCESS_KEY_ID'
    | 'R2_SECRET_ACCESS_KEY'
    | 'R2_EVIDENCE_ACCESS_KEY_ID'
    | 'R2_EVIDENCE_SECRET_ACCESS_KEY'
    | 'R2_BUCKET_QUARANTINE'
    | 'R2_BUCKET_ORIGINALS'
    | 'R2_BUCKET_VARIANTS'
  >
>;

/**
 * The three media buckets from the validated environment, or the names (never values) missing.
 * A bucket name falls back to its `.env.example` name on a local machine only (P-0532).
 */
export const mediaStorageFromEnv = (env: MediaEnv): MediaStorage => {
  const buckets = {
    quarantine: bucketName(env.APP_ENV, env.R2_BUCKET_QUARANTINE, 'media-quarantine'),
    originals: bucketName(env.APP_ENV, env.R2_BUCKET_ORIGINALS, 'media-originals'),
    variants: bucketName(env.APP_ENV, env.R2_BUCKET_VARIANTS, 'media-variants'),
  };
  const required = {
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_QUARANTINE: buckets.quarantine,
    R2_BUCKET_ORIGINALS: buckets.originals,
    R2_BUCKET_VARIANTS: buckets.variants,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  // The evidence token: both halves or neither (one alone is named as missing, never half-used).
  const evidenceId = env.R2_EVIDENCE_ACCESS_KEY_ID;
  const evidenceSecret = env.R2_EVIDENCE_SECRET_ACCESS_KEY;
  if (evidenceId && !evidenceSecret) missing.push('R2_EVIDENCE_SECRET_ACCESS_KEY');
  if (evidenceSecret && !evidenceId) missing.push('R2_EVIDENCE_ACCESS_KEY_ID');
  if (missing.length > 0) return { ok: false, missing };
  const target = (
    bucket: string,
    token = { id: env.R2_ACCESS_KEY_ID!, secret: env.R2_SECRET_ACCESS_KEY! },
  ): ObjectTarget => ({
    endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    // R2 signs with region `auto`.
    credentials: { accessKeyId: token.id, secretAccessKey: token.secret, region: 'auto' },
    bucket,
  });
  const evidenceToken =
    evidenceId && evidenceSecret ? { id: evidenceId, secret: evidenceSecret } : null;
  return {
    ok: true,
    targets: {
      quarantine: target(buckets.quarantine!),
      originals: target(buckets.originals!),
      variants: target(buckets.variants!),
    },
    ...(evidenceToken
      ? {
          evidence: {
            quarantine: target(buckets.quarantine!, evidenceToken),
            originals: target(buckets.originals!, evidenceToken),
          },
        }
      : {}),
  };
};

/** The same from the process environment, read when a job runs. */
export const mediaStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): MediaStorage => mediaStorageFromEnv(loadEnv(source));
