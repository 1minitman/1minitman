import type { ObjectStorage } from './port';
import { createR2Storage, r2ConfigFromEnv, type R2StorageConfig } from './r2-storage';

/**
 * P-1055 (TRX-831; P-1052 M11): evidence (report and appeal screenshots, age-check documents,
 * privacy evidence) is signed with its own R2 token when one is set, so a leak of the media token
 * does not open it and the token can later be scoped to an evidence bucket (infra, recorded as a
 * gap). Both halves or neither: one without the other stops the API at start.
 */
export interface EvidenceTokenEnv {
  R2_EVIDENCE_ACCESS_KEY_ID: string;
  R2_EVIDENCE_SECRET_ACCESS_KEY: string;
  /**
   * P-1258 (TRX-1032; GAP-MOD04-57): the evidence bucket. Set, evidence's clean copies (processed
   * evidence, age-check documents, privacy evidence, frozen copies) are read and written there
   * instead of `originals`; uploads stay in `quarantine`. Empty: `originals`, as before. Set it
   * before any evidence is written, or copy what exists first (`evidence:copy`).
   */
  R2_BUCKET_EVIDENCE?: string;
}

/** The evidence token, null when unset; throws when only one half is set. */
export const evidenceToken = (
  env: EvidenceTokenEnv,
): { accessKeyId: string; secretAccessKey: string } | null => {
  const id = env.R2_EVIDENCE_ACCESS_KEY_ID;
  const secret = env.R2_EVIDENCE_SECRET_ACCESS_KEY;
  if (!id && !secret) return null;
  if (!id || !secret) {
    throw new Error(
      'evidence storage: set both R2_EVIDENCE_ACCESS_KEY_ID and R2_EVIDENCE_SECRET_ACCESS_KEY, or neither (see .env.example)',
    );
  }
  return { accessKeyId: id, secretAccessKey: secret };
};

/**
 * The media storage settings for evidence: signed with the evidence token when one is set, and
 * with `originals` the evidence bucket when one is set; null when neither is (the media store
 * serves evidence as it is).
 */
export const evidenceR2Config = (
  env: EvidenceTokenEnv & Parameters<typeof r2ConfigFromEnv>[0],
): R2StorageConfig | null => {
  const token = evidenceToken(env);
  const bucket = env.R2_BUCKET_EVIDENCE ?? '';
  if (!token && !bucket) return null;
  const media = r2ConfigFromEnv(env);
  return {
    ...media,
    ...(token ?? {}),
    buckets: { ...media.buckets, ...(bucket ? { originals: bucket } : {}) },
  };
};

/**
 * The store evidence is signed with: its own when the evidence token or the evidence bucket is
 * set; else the media store (review of #1024: the wiring `main.ts` uses, so every branch is
 * tested). Null without a media store.
 */
export const evidenceStorageFor = (
  env: EvidenceTokenEnv & Parameters<typeof r2ConfigFromEnv>[0],
  mediaStorage: ObjectStorage | null,
  timeoutMs?: R2StorageConfig['timeoutMs'],
): { storage: ObjectStorage | null; ownToken: boolean; ownBucket: boolean } => {
  if (!mediaStorage) return { storage: null, ownToken: false, ownBucket: false };
  const config = evidenceR2Config(env);
  if (!config) return { storage: mediaStorage, ownToken: false, ownBucket: false };
  return {
    storage: createR2Storage({ ...config, ...(timeoutMs ? { timeoutMs } : {}) }),
    ownToken: evidenceToken(env) !== null,
    ownBucket: Boolean(env.R2_BUCKET_EVIDENCE),
  };
};
