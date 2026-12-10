import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { betaInviteCodeHash } from './beta-invites';

describe('betaInviteCodeHash (GAP-MOD03-58)', () => {
  test('is hex SHA-256 of the code trimmed and upper-cased', () => {
    const expected = createHash('sha256').update('LAG-7Q2X-91KD').digest('hex');
    expect(betaInviteCodeHash('LAG-7Q2X-91KD')).toBe(expected);
    expect(betaInviteCodeHash('  lag-7q2x-91kd \n')).toBe(expected);
    expect(betaInviteCodeHash('LAG-7Q2X-91KE')).not.toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });
});
