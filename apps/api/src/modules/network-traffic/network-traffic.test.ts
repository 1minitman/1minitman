import { describe, expect, test } from 'bun:test';
import { bucketFor, rangeProblem } from './index';

// MOD-17-API-03a (P-0844): the bucket and range rules of plan §3.2 and §4.1.

const at = (hours: number) => new Date(Date.UTC(2026, 0, 1) + hours * 3_600_000);

describe('network reads: buckets and ranges', () => {
  test('§3.2: minutes up to 24 hours, hours up to 7 days, then days', () => {
    expect(bucketFor(at(0), at(0.25))).toBe('minute');
    expect(bucketFor(at(0), at(24))).toBe('minute');
    expect(bucketFor(at(0), at(25))).toBe('hour');
    expect(bucketFor(at(0), at(7 * 24))).toBe('hour');
    expect(bucketFor(at(0), at(7 * 24 + 1))).toBe('day');
    expect(bucketFor(at(0), at(30 * 24))).toBe('day');
  });

  test('§4.1: a range must end after it starts and be at most the configured days wide', () => {
    expect(rangeProblem(at(0), at(31 * 24), 31)).toBeNull();
    expect(rangeProblem(at(0), at(31 * 24 + 1), 31)).toContain('at most 31 days');
    expect(rangeProblem(at(1), at(1), 31)).toContain('end after it starts');
    expect(rangeProblem(at(2), at(1), 31)).toContain('end after it starts');
  });
});
