import { deleteObject, type ObjectTarget } from '@1minitman/storage';
import { bounded, EVIDENCE_DELETE_TIMEOUT_MS } from '../jobs/evidence-purge';
import type { MediaStorage } from '../media/settings';

// The frozen copies the evidence parts of `retention.purge` delete with their rows (P-1063;
// TRX-839; migration 0316): `evidence.freeze` writes each in `originals` with the evidence token
// (`e/frozen/…`), so they are deleted there with the same token, inside the batch's transaction
// and before its rows go: a failed delete rolls the batch back and the rows and their copies stay
// for the next run. A copy already gone counts as deleted.

export interface FrozenCopyDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage?: () => MediaStorage;
  appEnv?: string;
}

/**
 * Where frozen copies are deleted, or null when no storage is configured: then rows that have a
 * copy are not due (they wait for a run with storage), which only `local` allows; anywhere else a
 * part with a storage source and no settings fails, as the media part does.
 */
export const frozenCopyTarget = (deps: FrozenCopyDeps, part: string): ObjectTarget | null => {
  if (!deps.storage) return null;
  const storage = deps.storage();
  if (storage.ok) return (storage.evidence ?? storage.targets).originals;
  if ((deps.appEnv ?? 'local') === 'local') return null;
  throw new Error(`retention.purge ${part} is not configured: set ${storage.missing.join(', ')}`);
};

/** Deletes each frozen copy, one bounded call at a time. */
export const deleteFrozenCopies = async (
  target: ObjectTarget,
  keys: readonly (string | null)[],
  signal?: AbortSignal,
  timeoutMs = EVIDENCE_DELETE_TIMEOUT_MS,
) => {
  for (const key of new Set(keys)) {
    if (!key) continue;
    await bounded((bound) => deleteObject(target, key, { signal: bound }), timeoutMs, signal);
  }
};
