import { freezeEvidence, type FreezeOptions } from '../evidence/freeze';
import { mediaStorageFromProcess, type MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';
import { appEnvFromProcess } from '../config/env';

export interface EvidenceFreezeDeps {
  /** Read at run time, so a worker without storage settings still starts. */
  storage: () => MediaStorage;
  appEnv: string;
  /** Tests only: run options (the database is shared in CI). */
  run?: Pick<FreezeOptions, 'batchSize' | 'onlyIds' | 'callTimeoutMs'>;
}

/**
 * `evidence.freeze` (P-1063; TRX-839; GAP-MOD09-101): every 5 minutes (`worker_jobs.cron`,
 * migration 0316), each report and appeal evidence row's file is copied into a frozen copy in
 * `originals` (evidence/freeze.ts); the rows stored before 0316 are its backfill. Not destructive:
 * it only writes copies. Without storage settings it is skipped in `local` and fails elsewhere.
 * A storage failure leaves its rows for the next run and fails the run, so it shows. Counts only.
 */
export const createEvidenceFreeze = (deps: EvidenceFreezeDeps) =>
  defineJob({
    name: 'evidence.freeze',
    async handle(_payload, { database, logger, signal }) {
      const storage = deps.storage();
      if (!storage.ok) {
        if (deps.appEnv === 'local') {
          logger.warn('evidence.freeze skipped: not configured', { missing: storage.missing });
          return;
        }
        throw new Error(`evidence.freeze is not configured: set ${storage.missing.join(', ')}`);
      }
      const counts = await freezeEvidence(database, storage, {
        ...deps.run,
        ...(signal ? { signal } : {}),
      });
      if (counts.copied + counts.sourceMissing + counts.alreadyFrozen + counts.failed > 0) {
        logger.info('evidence.freeze finished', { ...counts });
      }
      if (counts.failed > 0) {
        throw new Error(`evidence.freeze could not copy ${counts.failed} evidence files`);
      }
    },
  });

export const evidenceFreeze = createEvidenceFreeze({
  storage: mediaStorageFromProcess,
  appEnv: appEnvFromProcess(),
});
