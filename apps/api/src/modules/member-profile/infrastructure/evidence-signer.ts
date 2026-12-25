import type { ObjectStorage } from '../../../platform/storage/port';
import { ADMIN_URL_MAX_SECONDS } from './variant-signer';

// Console links to processed evidence (P-0760, TRX-537; GAP-MOD09-61). `media.process` writes no
// renditions for kind `evidence`: it re-encodes the upload (metadata stripped) and stores the clean
// copy in `originals` at the asset's `storage_key`, deleting the raw upload from quarantine
// (MOD-09 P-0503). A report's screenshots and an appeal's evidence are therefore signed there, as
// the age-check document is: never the quarantine bucket, never before the asset is `active`. The
// response type is the object's own, which the worker set from the clean copy.

/** `u/<user>/<media>`: the key the member upload made (`media_assets_own_add`, 0077). */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EVIDENCE_KEY = new RegExp(`^u/${UUID}/${UUID}$`);

export interface EvidenceAsset {
  mediaId: string;
  userId: string;
  kind: string;
  status: string;
  storageKey: string;
}

export interface SignedEvidence {
  url: string;
  expires_at: string;
}

/** Whether the asset is processed evidence whose clean copy the console may open. */
export const isSignableEvidence = (asset: EvidenceAsset): boolean =>
  asset.kind === 'evidence' &&
  asset.status === 'active' &&
  EVIDENCE_KEY.test(asset.storageKey) &&
  asset.storageKey === `u/${asset.userId}/${asset.mediaId}`;

/**
 * A console link (at most 5 minutes, [ADM A01]) to the clean copy of processed evidence in
 * `originals`; null for anything else (another kind, still processing, rejected or deleted, or a
 * key that is not this member's own upload).
 */
export const signEvidenceOriginal = (
  storage: Pick<ObjectStorage, 'presignDownload'>,
  asset: EvidenceAsset,
  /** The link's life: `storage.download_url_seconds` where the caller reads it (P-0995). */
  seconds: number = ADMIN_URL_MAX_SECONDS,
): SignedEvidence | null => {
  if (!isSignableEvidence(asset)) return null;
  const link = storage.presignDownload(
    { bucket: 'originals', key: asset.storageKey },
    { expiresInSeconds: seconds },
  );
  return { url: link.url, expires_at: link.expiresAt.toISOString() };
};
