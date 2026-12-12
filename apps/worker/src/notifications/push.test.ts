import { describe, expect, test } from 'bun:test';
import { inQuietHours, pushIsSilent, ticketsOutcome } from './push';

// Pure rules of push delivery (MOD-11-WRK-02a; MOD-11 rules 7, 12; TRX-191).

describe('inQuietHours', () => {
  test('a window across midnight: the start is inside, the end is not', () => {
    for (const time of ['23:00', '23:59', '00:00', '03:30', '06:59']) {
      expect({ time, quiet: inQuietHours(time, '23:00', '07:00') }).toEqual({ time, quiet: true });
    }
    for (const time of ['07:00', '12:00', '22:59']) {
      expect({ time, quiet: inQuietHours(time, '23:00', '07:00') }).toEqual({ time, quiet: false });
    }
  });

  test('a window within one day', () => {
    expect(inQuietHours('13:00', '12:30', '14:00')).toBe(true);
    expect(inQuietHours('12:29', '12:30', '14:00')).toBe(false);
    expect(inQuietHours('14:00', '12:30', '14:00')).toBe(false);
  });

  test('seconds in the stored times are ignored; an empty window holds nothing', () => {
    expect(inQuietHours('23:30', '23:00:00', '07:00:00')).toBe(true);
    expect(inQuietHours('08:00', '08:00', '08:00')).toBe(false);
  });
});

describe('pushIsSilent', () => {
  const quiet = { enabled: true, start: '23:00', end: '07:00' };

  test('inside quiet hours a push is silent; outside it is not (rule 7)', () => {
    expect(pushIsSilent({ ...quiet, localTime: '01:00' }, false)).toBe(true);
    expect(pushIsSilent({ ...quiet, localTime: '12:00' }, false)).toBe(false);
  });

  test('a template that bypasses quiet hours is never silent (rule 8)', () => {
    expect(pushIsSilent({ ...quiet, localTime: '01:00' }, true)).toBe(false);
    expect(pushIsSilent({ ...quiet, localTime: null }, true)).toBe(false);
  });

  test('quiet hours off: never silent; no known time zone: silent, the safe side', () => {
    expect(pushIsSilent({ ...quiet, enabled: false, localTime: '01:00' }, false)).toBe(false);
    expect(pushIsSilent({ ...quiet, enabled: false, localTime: null }, false)).toBe(false);
    expect(pushIsSilent({ ...quiet, localTime: null }, false)).toBe(true);
  });
});

describe('ticketsOutcome', () => {
  test('sent when one device took it, with that ticket as the message id', () => {
    expect(
      ticketsOutcome([
        { status: 'error', error: 'device_not_registered' },
        { status: 'ok', id: 'tk_2' },
        { status: 'ok', id: 'tk_3' },
      ]),
    ).toEqual({ status: 'sent', id: 'tk_2' });
  });

  test('failed with the first refusal when no device took it', () => {
    expect(
      ticketsOutcome([
        { status: 'error', error: 'message_too_big' },
        { status: 'error', error: 'device_not_registered' },
      ]),
    ).toEqual({ status: 'failed', error: 'push_message_too_big' });
    expect(ticketsOutcome([])).toEqual({ status: 'failed', error: 'push_no_ticket' });
  });
});
