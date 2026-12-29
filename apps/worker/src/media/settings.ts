import { deleteObject, type ObjectTarget } from '@1minitman/storage';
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
 * evidence token (`R2_EVIDENCE_*`) when one is set; absent, the media token. P-1258 (TRX-1032;
 * GAP-MOD04-57): its `originals` is the evidence bucket (`R2_BUCKET_EVIDENCE`) when one is set;
 * uploads stay in `quarantine`. `previousOriginals` is then the media `originals`, where evidence
 * written before the bucket was set (and copied by `evidence:copy`, never moved) may still be: a
 * deletion of evidence removes it from both.
 */
export type EvidenceTargets = Pick<MediaTargets, 'quarantine' | 'originals'> & {
  previousOriginals?: ObjectTarget;
};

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
    | 'R2_BUCKET_EVIDENCE'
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
    evidenceId && evidenceSecret ? { id: evidenceId, secret: evidenceSecret } : undefined;
  const evidenceBucket = env.R2_BUCKET_EVIDENCE ?? '';
  const targets = {
    quarantine: target(buckets.quarantine!),
    originals: target(buckets.originals!),
    variants: target(buckets.variants!),
  };
  return {
    ok: true,
    targets,
    evidence: {
      quarantine: target(buckets.quarantine!, evidenceToken),
      originals: target(evidenceBucket || buckets.originals!, evidenceToken),
      ...(evidenceBucket ? { previousOriginals: targets.originals } : {}),
    },
  };
};

/** A ready storage's evidence targets (a hand-built storage without them: the media targets). */
export const evidenceTargetsOf = (storage: {
  targets: MediaTargets;
  evidence?: EvidenceTargets;
}): EvidenceTargets => storage.evidence ?? storage.targets;

/**
 * P-1258 (TRX-1032): deletes an evidence object from a bucket it may be in. `originals` means the
 * evidence bucket and, when one is set, the media `originals` too, where a copy written before it
 * was set may remain (`evidence:copy` copies, never moves). A missing object counts as deleted.
 */
export const deleteEvidenceObject = async (
  evidence: EvidenceTargets,
  bucket: 'quarantine' | 'originals',
  key: string,
  options: Parameters<typeof deleteObject>[2] = {},
): Promise<void> => {
  if (bucket === 'quarantine') return deleteObject(evidence.quarantine, key, options);
  await deleteObject(evidence.originals, key, options);
  if (evidence.previousOriginals) await deleteObject(evidence.previousOriginals, key, options);
};

/** The same from the process environment, read when a job runs. */
export const mediaStorageFromProcess = (
  source: Record<string, string | undefined> = process.env,
): MediaStorage => mediaStorageFromEnv(loadEnv(source));
