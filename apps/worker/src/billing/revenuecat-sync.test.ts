import { expect, test } from 'bun:test';
import { endOfAccess } from './revenuecat-sync';

// MOD-10-API-03 (P-0508): until when a grant lasts (rule 9).

test('grace never shortens access, and extends it past an expiry', () => {
  const expires = '2026-12-10T00:00:00Z';
  const grace = '2026-12-20T00:00:00Z';
  expect(endOfAccess('active', expires, grace)).toBe(expires);
  expect(endOfAccess('grace', expires, grace)).toBe(grace);
  expect(endOfAccess('grace', '2027-01-01T00:00:00Z', grace)).toBe('2027-01-01T00:00:00Z');
  expect(endOfAccess('grace', null, grace)).toBe(grace);
  expect(endOfAccess('grace', expires, null)).toBe(expires);
});
