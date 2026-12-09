import { describe, expect, test } from 'bun:test';
import {
  activeMaintenance,
  isOsBelow,
  isWindowActive,
  parseOsVersion,
  updateState,
  type AppVersionRow,
  type MaintenanceWindowRow,
} from './bootstrap';

// MOD-02 rules 10 and 11, and the owner's fourth OB1 state (GAP-MOD02-13 (a), TRX-132).
const row: AppVersionRow = {
  minSupported: '1.4.0',
  latest: '1.6.2',
  storeUrl: 'https://apps.example.test/app',
  downloadMb: 84.5,
  minOsVersion: '16.0',
  releaseNotesKey: 'release.1_6_2',
  runtimeVersion: '1.6.0',
};
const android: AppVersionRow = { ...row, minOsVersion: '29' };

describe('updateState (rule 10 and TRX-132)', () => {
  test.each([
    ['1.3.9', 'required'],
    ['1.4.0', 'recommended'],
    ['1.6.1', 'recommended'],
    ['1.6.2', 'none'],
    ['1.10.0', 'none'],
  ] as const)('version %s is %s', (version, state) => {
    expect(updateState({ platform: 'ios', version, row })).toBe(state);
  });

  test('rule 10: below min_supported is required, below latest recommended, else none', () => {
    const versions = ['0.9.9', '1.3.9', '1.4.0', '1.6.1', '1.6.2', '1.6.3', '2.0.0'];
    expect(versions.map((version) => updateState({ platform: 'ios', version, row }))).toEqual([
      'required',
      'required',
      'recommended',
      'recommended',
      'none',
      'none',
      'none',
    ]);
  });

  test('versions compare as numbers, not text', () => {
    expect(
      updateState({ platform: 'ios', version: '1.10.0', row: { ...row, latest: '1.9.0' } }),
    ).toBe('none');
  });

  test('a required update the system cannot install is os_unsupported', () => {
    expect(updateState({ platform: 'ios', version: '1.3.0', osVersion: '15.7', row })).toBe(
      'os_unsupported',
    );
    expect(
      updateState({ platform: 'android', version: '1.3.0', osVersion: '28', row: android }),
    ).toBe('os_unsupported');
  });

  test('a recommended update the system cannot install is not offered', () => {
    expect(updateState({ platform: 'ios', version: '1.5.0', osVersion: '15.7', row })).toBe('none');
  });

  test('a system at or above the minimum keeps the plain states', () => {
    expect(updateState({ platform: 'ios', version: '1.3.0', osVersion: '16', row })).toBe(
      'required',
    );
    expect(
      updateState({ platform: 'android', version: '1.5.0', osVersion: '34', row: android }),
    ).toBe('recommended');
  });

  test('no system version sent: the plain states', () => {
    expect(updateState({ platform: 'ios', version: '1.3.0', row })).toBe('required');
  });

  test('web, no row, or a row that does not parse: none', () => {
    expect(updateState({ platform: 'web', version: '0.0.1', row })).toBe('none');
    expect(updateState({ platform: 'ios', version: '0.0.1', row: null })).toBe('none');
    expect(
      updateState({ platform: 'ios', version: '0.0.1', row: { ...row, minSupported: 'v2' } }),
    ).toBe('none');
    expect(updateState({ platform: 'ios', version: 'x', row })).toBe('none');
  });
});

describe('isOsBelow', () => {
  test('iOS compares part by part; a missing part is 0', () => {
    expect(isOsBelow('ios', '15.7.1', '16.0')).toBe(true);
    expect(isOsBelow('ios', '16', '16.0')).toBe(false);
    expect(isOsBelow('ios', '16.0.1', '16')).toBe(false);
    expect(isOsBelow('ios', '9.3', '10')).toBe(true);
  });

  test('Android compares API levels; a dotted value says nothing', () => {
    expect(isOsBelow('android', '28', '29')).toBe(true);
    expect(isOsBelow('android', '29', '29')).toBe(false);
    expect(isOsBelow('android', '13.0', '29')).toBe(false);
    expect(isOsBelow('android', '28', '10.0')).toBe(false);
  });

  test('web, a missing side, or a value not in the form: false', () => {
    expect(isOsBelow('web', '1', '2')).toBe(false);
    expect(isOsBelow('ios', undefined, '16')).toBe(false);
    expect(isOsBelow('ios', '15', null)).toBe(false);
    expect(isOsBelow('ios', '15', 'sixteen')).toBe(false);
  });

  test('parseOsVersion', () => {
    expect(parseOsVersion('17.4')).toEqual([17, 4]);
    expect(parseOsVersion('34')).toEqual([34]);
    expect(parseOsVersion('17.4.1.2')).toBeNull();
    expect(parseOsVersion('')).toBeNull();
  });
});

describe('maintenance windows (rule 11)', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const window = (over: Partial<MaintenanceWindowRow> = {}): MaintenanceWindowRow => ({
    kind: 'maintenance',
    platforms: ['ios', 'android', 'web'],
    startsAt: new Date('2026-12-09T11:00:00Z'),
    endsAt: new Date('2026-12-09T13:00:00Z'),
    cancelledAt: null,
    readOnly: false,
    messageKey: 'maintenance.default',
    statusPageUrl: null,
    ...over,
  });

  test('active: started, not ended, not cancelled, for the platform', () => {
    expect(isWindowActive(window(), 'ios', now)).toBe(true);
    expect(isWindowActive(window({ endsAt: null }), 'ios', now)).toBe(true);
    expect(isWindowActive(window({ startsAt: now }), 'ios', now)).toBe(true);
    expect(isWindowActive(window({ endsAt: now }), 'ios', now)).toBe(false);
    expect(isWindowActive(window({ startsAt: new Date('2026-12-09T12:00:01Z') }), 'ios', now)).toBe(
      false,
    );
    expect(isWindowActive(window({ cancelledAt: now }), 'ios', now)).toBe(false);
    expect(isWindowActive(window({ platforms: ['android'] }), 'ios', now)).toBe(false);
  });

  test('none active: null', () => {
    expect(activeMaintenance([], 'web', now)).toBeNull();
    expect(activeMaintenance([window({ platforms: ['ios'] })], 'web', now)).toBeNull();
  });

  test('the latest started is shown; read-only if any active window is', () => {
    const shown = activeMaintenance(
      [
        window({ readOnly: true, messageKey: 'first' }),
        window({ startsAt: new Date('2026-12-09T11:30:00Z'), messageKey: 'second' }),
        window({ startsAt: new Date('2026-12-09T11:15:00Z'), messageKey: 'third' }),
      ],
      'ios',
      now,
    );
    expect(shown?.messageKey).toBe('second');
    expect(shown?.anyReadOnly).toBe(true);
  });
});
