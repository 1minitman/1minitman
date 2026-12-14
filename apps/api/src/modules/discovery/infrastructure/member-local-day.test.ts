import { describe, expect, test } from 'bun:test';
import { localDayIn } from './member-local-day';

describe('localDayIn', () => {
  test('the calendar date in the zone, YYYY-MM-DD', () => {
    const at = new Date('2026-12-12T23:30:00Z');
    expect(localDayIn('UTC', at)).toBe('2026-12-12');
    expect(localDayIn('Africa/Lagos', at)).toBe('2026-12-13');
    expect(localDayIn('America/Los_Angeles', at)).toBe('2026-12-12');
  });

  test('an unknown zone is null, so the caller falls back', () => {
    expect(localDayIn('Mars/Olympus_Mons', new Date())).toBeNull();
  });
});
