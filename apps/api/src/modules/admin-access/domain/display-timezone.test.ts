import { describe, expect, test } from 'bun:test';
import { displayTimeZoneOf } from './display-timezone';

describe('admin.display_timezone (P-1348, GAP-MOD00-05)', () => {
  test('an IANA zone the runtime knows is answered as stored', () => {
    expect(displayTimeZoneOf('Africa/Lagos')).toBe('Africa/Lagos');
    expect(displayTimeZoneOf('Europe/London')).toBe('Europe/London');
    expect(displayTimeZoneOf('UTC')).toBe('UTC');
  });

  test('anything else is null, so the console keeps the browser zone', () => {
    for (const value of [
      undefined,
      null,
      '',
      'WAT',
      'Not/AZone',
      'EST',
      42,
      ['Africa/Lagos'],
      'x'.repeat(65),
    ]) {
      expect(displayTimeZoneOf(value)).toBeNull();
    }
  });
});
