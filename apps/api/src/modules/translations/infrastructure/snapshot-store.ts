import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SnapshotStore } from '../application/translations';

// Where publish snapshots live (TRX-082: "snapshot file in R2"; TRX-129). [TR §4.3] names five
// R2 buckets and none of them fits: `exports` and `backups` have lifecycle rules that would
// delete a live catalogue. Until the owner creates a bucket for them (owner item, TRX-129), the
// API writes snapshots through this port to a local directory; an R2 adapter takes its place
// with no change to the callers.

export type { SnapshotStore };

/** The only keys a snapshot has (`snapshotKey`); anything else is refused, never resolved. */
const SNAPSHOT_KEY = /^i18n\/(en|pcm|fr)\/v[0-9]{1,9}-[0-9a-f]{16}\.json$/;

export const assertSnapshotKey = (key: string) => {
  if (!SNAPSHOT_KEY.test(key)) throw new Error(`not a snapshot key: ${key}`);
};

/**
 * Snapshots as files under `root`; written to a temporary name, then renamed into place. Durable
 * only where the directory outlives every deploy: on a developer's machine, not on a hosted
 * service (GAP-MOD02-17).
 */
export const createDirectorySnapshotStore = (
  root: string,
  options: { durable: boolean } = { durable: false },
): SnapshotStore => {
  const base = resolve(root);
  const pathOf = (key: string) => {
    assertSnapshotKey(key);
    return join(base, key);
  };
  return {
    durable: options.durable,
    async put(key, body) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, body, 'utf8');
      await rename(temporary, path);
    },
    async get(key) {
      try {
        return await readFile(pathOf(key), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  };
};

/** In memory, for tests. */
export const createMemorySnapshotStore = (): SnapshotStore & { files: Map<string, string> } => {
  const files = new Map<string, string>();
  return {
    durable: true,
    files,
    put(key, body) {
      assertSnapshotKey(key);
      files.set(key, body);
      return Promise.resolve();
    },
    get(key) {
      assertSnapshotKey(key);
      return Promise.resolve(files.get(key) ?? null);
    },
  };
};
