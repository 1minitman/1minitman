import {
  claimTimeoutMinutes,
  expireAgeChecks,
  releaseStaleClaims,
  type Database,
} from '@1minitman/db';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

/**
 * One step of `cases.release_stale`. The job is shared (rulings R16 and R29): MOD-04 builds it
 * with the claim release, and a later module adds its own step here rather than a second job
 * (MOD-09 adds "expire age checks past due_at", the rest of the catalogue row's description).
 */
export interface ReleaseStep {
  name: string;
  run(database: Database, context: { signal?: AbortSignal; logger: Logger }): Promise<number>;
}

/**
 * Claims idle past `cases.claim_timeout_minutes` go back to their queue, for every queue that
 * registered with the review queue (A12, A13, A14 share `moderation_cases`). Consoles see the
 * released cases on their next poll; the worker sends no stream event for them.
 */
export const claimReleaseStep: ReleaseStep = {
  name: 'claims',
  async run(database) {
    const minutes = await claimTimeoutMinutes(database.sql);
    const released = await releaseStaleClaims(database.sql, { minutes });
    return released.length;
  },
};

/**
 * Age checks past `due_at` with no ID sent expire and reopen their case (MOD-09-WRK-01 part,
 * P-0619; `expireAgeChecks`): A14's queue sees them on its next poll; the profile stays hidden.
 */
export const ageCheckExpiryStep: ReleaseStep = {
  name: 'age_checks',
  async run(database) {
    return (await expireAgeChecks(database.sql)).length;
  },
};

/** The steps in run order: MOD-04's claim release, then MOD-09's age-check expiry. */
export const RELEASE_STEPS: readonly ReleaseStep[] = [claimReleaseStep, ageCheckExpiryStep];

/** Runs each step in order; a step's failure is logged and the next step still runs. */
export const runReleaseSteps = async (
  database: Database,
  steps: readonly ReleaseStep[],
  context: { signal?: AbortSignal; logger: Logger },
): Promise<Record<string, number | 'failed'>> => {
  const outcome: Record<string, number | 'failed'> = {};
  let failed: unknown = null;
  for (const step of steps) {
    if (context.signal?.aborted) break;
    try {
      outcome[step.name] = await step.run(database, context);
    } catch (error) {
      outcome[step.name] = 'failed';
      failed ??= error;
      context.logger.warn('release step failed', {
        step: step.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A failed step fails the run, so the job's failure count and alerting see it.
  if (failed) throw failed;
  return outcome;
};

/**
 * `cases.release_stale` (TRX-049 row, every 5 minutes; MOD-04-API-05, TRX-206): the shared
 * stale-claim release of rulings R16 and R29. Schedule and switch: `worker_jobs` (migration 0007).
 */
export const createCasesReleaseStale = (steps: readonly ReleaseStep[] = RELEASE_STEPS) =>
  defineJob({
    name: 'cases.release_stale',
    async handle(_payload, { database, logger, signal }) {
      const outcome = await runReleaseSteps(database, steps, { signal, logger });
      logger.info('stale claims released', outcome);
    },
  });

export const casesReleaseStale = createCasesReleaseStale();
