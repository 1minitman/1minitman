import { afterEach, describe, expect, it } from 'vitest';
import { apiNow, forgetApiClock, heardApiDate } from './api-clock';

const local = Date.parse('2026-03-01T10:10:00.000Z');

describe('the API clock', () => {
  afterEach(forgetApiClock);

  it("is this computer's clock until the API has answered", () => {
    expect(apiNow(local)).toBe(local);
  });

  it('follows the Date header: a computer ten minutes fast reads ten minutes back', () => {
    heardApiDate('Sun, 01 Mar 2026 10:00:00 GMT', local);
    expect(apiNow(local)).toBe(Date.parse('2026-03-01T10:00:00.000Z'));
    expect(apiNow(local + 60_000)).toBe(Date.parse('2026-03-01T10:01:00.000Z'));
  });

  it('a computer that is slow reads forward; the newest answer wins', () => {
    heardApiDate('Sun, 01 Mar 2026 10:00:00 GMT', local);
    heardApiDate('Sun, 01 Mar 2026 10:15:00 GMT', local);
    expect(apiNow(local)).toBe(Date.parse('2026-03-01T10:15:00.000Z'));
  });

  it('ignores a missing or unreadable header', () => {
    heardApiDate('Sun, 01 Mar 2026 10:00:00 GMT', local);
    heardApiDate(null, local);
    heardApiDate('not a date', local);
    expect(apiNow(local)).toBe(Date.parse('2026-03-01T10:00:00.000Z'));
  });
});
