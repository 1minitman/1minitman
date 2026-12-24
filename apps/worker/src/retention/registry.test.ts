import { describe, expect, test } from 'bun:test';
import { RETENTION_REGISTRY } from '@1minitman/db';
import { jobs, pendingJobs, retentionParts } from '../jobs/index';

// Every retention rule has its job (MOD-16-WRK-03 part B, P-0736; MOD-16 plan §10 exit gate:
// "every row of [TR §16.1] maps to a named job"). The registry (1MM-DB-06 §5) names each rule's
// jobs: a rule enforced by `retention.purge` must have a part that says so, and every other job it
// names is built (in the job list) or still pending with its owner, so what is missing is visible.

/** Rules `retention.purge` cannot enforce yet, with the reason. */
const NO_PART_YET: Readonly<Record<string, string>> = {
  consent_receipts:
    'the period waits on the lawyer (GAP-MOD16-10) and the append-only trigger blocks the delete (GAP-DB05-04)',
};

describe('the retention registry against the jobs', () => {
  test('every rule enforced by retention.purge has a part that names it, but the listed ones', () => {
    const covered = new Set(retentionParts.flatMap((part) => part.rules ?? []));
    const missing = RETENTION_REGISTRY.filter((rule) => rule.jobs.includes('retention.purge'))
      .map((rule) => rule.id)
      .filter((id) => !covered.has(id) && !(id in NO_PART_YET));
    expect(missing).toEqual([]);
    // The list only shrinks: a rule with a part leaves it.
    expect(Object.keys(NO_PART_YET).filter((id) => covered.has(id))).toEqual([]);
  });

  test('every rule a part names is in the registry', () => {
    const ids = new Set(RETENTION_REGISTRY.map((rule) => rule.id));
    expect(retentionParts.flatMap((part) => part.rules ?? []).filter((id) => !ids.has(id))).toEqual(
      [],
    );
  });

  test('every other job the registry names is built or pending with an owner', () => {
    const built = new Set(jobs.map((job) => job.name));
    const pending = new Map(pendingJobs.map((job) => [job.name, job.owner]));
    const unknown = [...new Set(RETENTION_REGISTRY.flatMap((rule) => rule.jobs))].filter(
      (name) => !built.has(name) && !pending.has(name),
    );
    expect(unknown).toEqual([]);
  });
});
