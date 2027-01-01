import type { ListedObject, ObjectRemover } from '../media/object-deletions';
import type { WebUploadObjectStore } from './storage';

// Website uploads live in the media quarantine bucket (storage.ts), so a job that deletes one
// lists it in media_object_deletions as `quarantine` (P-1406, TRX-1181): the retry in
// `retention.purge` (the cms-media part) deletes it through the same bucket if the job's own
// delete after the commit fails.

/** The listed objects of these website upload keys. */
export const quarantineObjects = (keys: readonly string[]): ListedObject[] =>
  keys.map((key) => ({ bucket: 'quarantine', key }));

/** Deletes a listed website upload through the job's store. */
export const storeRemover =
  (store: WebUploadObjectStore): ObjectRemover =>
  (object, options) =>
    store.delete(object.key, options);
