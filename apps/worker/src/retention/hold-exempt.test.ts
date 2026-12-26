import { describe, expect, test } from 'bun:test';
import { jobs, retentionParts } from '../jobs/index';
import { HOLD_EXEMPT } from './hold-exempt';

describe('purges exempt from the legal-hold check (P-1058)', () => {
  test('each is a real job or retention.purge part, with its reason', () => {
    const names = new Set([...jobs.map((job) => job.name), ...retentionParts.map((p) => p.name)]);
    expect(Object.keys(HOLD_EXEMPT).filter((name) => !names.has(name))).toEqual([]);
    for (const reason of Object.values(HOLD_EXEMPT)) expect(reason.length).toBeGreaterThan(40);
  });
});
