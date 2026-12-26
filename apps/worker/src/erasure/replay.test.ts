import { expect, test } from 'bun:test';
import { jobs } from '../jobs';
import { PURGE_JOBS, purgeJobsFrom } from './replay';

// P-1060 (TRX-836): the purges a replay runs are all jobs the worker has.

test('every name in PURGE_JOBS is a job in the registry, listed once', () => {
  const names = new Set(jobs.map((job) => job.name));
  expect(PURGE_JOBS.filter((name) => !names.has(name))).toEqual([]);
  expect(new Set(PURGE_JOBS).size).toBe(PURGE_JOBS.length);
  expect(purgeJobsFrom(jobs).map((job) => job.name)).toEqual([...PURGE_JOBS]);
  // retention.purge last: it deletes the objects of media the others soft-deleted.
  expect(PURGE_JOBS.at(-1)).toBe('retention.purge');
});

test('a name missing from the registry is refused', () => {
  expect(() => purgeJobsFrom([])).toThrow('replay: no job named');
});
