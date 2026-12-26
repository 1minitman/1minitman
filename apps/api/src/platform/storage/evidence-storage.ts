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

/** The media storage settings, signed with the evidence token; null when there is none. */
export const evidenceR2Config = (
  env: EvidenceTokenEnv & Parameters<typeof r2ConfigFromEnv>[0],
): R2StorageConfig | null => {
  const token = evidenceToken(env);
  return token ? { ...r2ConfigFromEnv(env), ...token } : null;
};

/**
 * The store evidence is signed with: its own, on the evidence token, when one is set; else the
 * media store (review of #1024: the wiring `main.ts` uses, so both branches are tested). Null
 * without a media store.
 */
export const evidenceStorageFor = (
  env: EvidenceTokenEnv & Parameters<typeof r2ConfigFromEnv>[0],
  mediaStorage: ObjectStorage | null,
  timeoutMs?: R2StorageConfig['timeoutMs'],
): { storage: ObjectStorage | null; ownToken: boolean } => {
  if (!mediaStorage) return { storage: null, ownToken: false };
  const config = evidenceR2Config(env);
  if (!config) return { storage: mediaStorage, ownToken: false };
  return {
    storage: createR2Storage({ ...config, ...(timeoutMs ? { timeoutMs } : {}) }),
    ownToken: true,
  };
};
