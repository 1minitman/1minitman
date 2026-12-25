import {
  getObjectText,
  ObjectStoreError,
  putObject,
  sha256Hex,
  type ObjectTarget,
} from '@1minitman/storage';
import { ProblemError } from '../../../platform/errors';
import { withOutboundTimeout } from '../../../platform/outbound';
import {
  DEFAULT_STORAGE_TIMEOUT_MS,
  r2ConfigFromEnv,
  type R2Env,
} from '../../../platform/storage/r2-storage';
import {
  assertSnapshotKey,
  createDirectorySnapshotStore,
  type SnapshotStore,
} from './snapshot-store';

// Publish snapshots in R2 (MOD-02-API-followup-r2-snapshot-store, P-0346; GAP-MOD02-17, TRX-082,
// TRX-129): the private bucket with no lifecycle rule that `infra/` makes per environment
// (`<env>-i18n-snapshots`, P-0341). Selected when `R2_BUCKET_I18N_SNAPSHOTS` is set; local and
// tests keep the directory store. The objects are signed with the shared SigV4 signer
// (`@1minitman/storage`), each call bounded by the storage timeout.

const PROVIDER = 'r2';
export const SNAPSHOT_CONTENT_TYPE = 'application/json';

/**
 * A failed call, as the rest of the API reports a storage vendor: `provider_error` with the
 * operation and status only (never a URL, key or credential); a timeout stays `provider_timeout`.
 */
const mapped = (operation: 'get' | 'put', error: unknown) => {
  if (error instanceof ProblemError) return error;
  if (error instanceof ObjectStoreError) {
    return new ProblemError('provider_error', {
      detail: `${PROVIDER} snapshot ${operation} answered ${error.status}`,
    });
  }
  return new ProblemError('provider_error', { detail: `${PROVIDER} snapshot ${operation} failed` });
};

/** Snapshots as objects in one bucket, durable across deploys. */
export const createR2SnapshotStore = (
  target: ObjectTarget,
  /**
   * The timeout of one call, or a reader of `vendors.r2.timeout_ms` asked on every call (P-0995);
   * `DEFAULT_STORAGE_TIMEOUT_MS` when absent.
   */
  options: { timeoutMs?: number | (() => Promise<number>) } = {},
): SnapshotStore => {
  const timeoutOf = async (): Promise<number> =>
    typeof options.timeoutMs === 'function'
      ? options.timeoutMs()
      : (options.timeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS);
  const run = <T>(operation: 'get' | 'put', work: (signal: AbortSignal) => Promise<T>) =>
    timeoutOf()
      .then((timeoutMs) => withOutboundTimeout({ provider: PROVIDER, timeoutMs }, work))
      .catch((error: unknown) => {
        throw mapped(operation, error);
      });
  return {
    durable: true,
    async put(key, body) {
      assertSnapshotKey(key);
      // The body's hash is signed, so the store refuses a body that changed on the way.
      await run('put', (signal) =>
        putObject(
          target,
          key,
          { file: new Blob([body]), sha256: sha256Hex(body), contentType: SNAPSHOT_CONTENT_TYPE },
          { signal },
        ),
      );
    },
    get(key) {
      assertSnapshotKey(key);
      return run('get', (signal) => getObjectText(target, key, { signal }));
    },
  };
};

/** The settings the snapshot store reads, from the validated environment. */
export interface SnapshotStoreEnv extends R2Env {
  APP_ENV: string;
  I18N_SNAPSHOT_DIR: string;
  R2_BUCKET_I18N_SNAPSHOTS: string;
}

/**
 * R2 when `R2_BUCKET_I18N_SNAPSHOTS` is set (its credentials are then required, and a missing one
 * stops the start, named); otherwise the directory, durable only on `local` (GAP-MOD02-17).
 */
export const snapshotStoreFromEnv = (
  env: SnapshotStoreEnv,
  /** Reads `vendors.r2.timeout_ms` on every call (P-0995); the API passes it, a CLI does not. */
  settings: { timeoutMs?: () => Promise<number> } = {},
): SnapshotStore => {
  if (!env.R2_BUCKET_I18N_SNAPSHOTS) {
    return createDirectorySnapshotStore(env.I18N_SNAPSHOT_DIR, {
      durable: env.APP_ENV === 'local',
    });
  }
  const r2 = r2ConfigFromEnv(env);
  return createR2SnapshotStore(
    {
      endpoint: r2.endpoint,
      credentials: {
        accessKeyId: r2.accessKeyId,
        secretAccessKey: r2.secretAccessKey,
        region: 'auto',
      },
      bucket: env.R2_BUCKET_I18N_SNAPSHOTS,
    },
    settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {},
  );
};
