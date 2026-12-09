import { describe, expect, test } from 'bun:test';
import {
  BadCursorError,
  compareVersions,
  decodeCursor,
  encodeCursor,
  flagPatchKind,
  isWindowInForce,
  remoteValueProblem,
  versionPreview,
} from './config-admin';

// MOD-02-API-05: the checks the admin config endpoints make before anything is written
// (rules 4, 7, 9, 11; GAP-MOD02-19 to GAP-MOD02-21).

const ranged = (value_type: string, min: number | null = null, max: number | null = null) => ({
  value_type,
  min_value: min,
  max_value: max,
});

describe('rule 4: a remote-config value fits its type and range', () => {
  test('each type', () => {
    expect(remoteValueProblem(ranged('int'), 3)).toBeNull();
    expect(remoteValueProblem(ranged('int'), 3.5)).toBe('Expected a whole number');
    expect(remoteValueProblem(ranged('int'), '3')).toBe('Expected a whole number');
    expect(remoteValueProblem(ranged('number'), 3.5)).toBeNull();
    expect(remoteValueProblem(ranged('number'), Number.NaN)).toBe('Expected a number');
    expect(remoteValueProblem(ranged('bool'), false)).toBeNull();
    expect(remoteValueProblem(ranged('bool'), 0)).toBe('Expected true or false');
    expect(remoteValueProblem(ranged('string'), 'x')).toBeNull();
    expect(remoteValueProblem(ranged('string'), 1)).toBe('Expected text');
    expect(remoteValueProblem(ranged('json'), { a: 1 })).toBeNull();
    expect(remoteValueProblem(ranged('json'), [1])).toBeNull();
    expect(remoteValueProblem(ranged('json'), 'x')).toBe('Expected an object or a list');
    expect(remoteValueProblem(ranged('other'), 1)).toBe('The key has an unknown value type');
  });

  test('JSON null clears a key of any type (rule 2)', () => {
    expect(remoteValueProblem(ranged('int', 1, 5), null)).toBeNull();
  });

  test('inclusive bounds, as numbers or numeric text', () => {
    const row = { value_type: 'int', min_value: '5', max_value: '20' };
    expect(remoteValueProblem(row, 5)).toBeNull();
    expect(remoteValueProblem(row, 20)).toBeNull();
    expect(remoteValueProblem(row, 4)).toBe('At least 5');
    expect(remoteValueProblem(row, 21)).toBe('At most 20');
    expect(remoteValueProblem(ranged('number', null, 1.5), 1.6)).toBe('At most 1.5');
    expect(remoteValueProblem(ranged('number', 0), -1)).toBe('At least 0');
  });
});

describe('rule 9: versions compare by number, not text', () => {
  test('order', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('0.9.0', '1.0.0')).toBeLessThan(0);
    expect(() => compareVersions('1.2', '1.2.3')).toThrow();
  });
});

describe('rule 11: an active window', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  test('started, not ended, not cancelled', () => {
    const base = { starts_at: at('2026-12-09T11:00:00Z'), ends_at: null, cancelled_at: null };
    expect(isWindowInForce(base, now)).toBe(true);
    expect(isWindowInForce({ ...base, starts_at: now }, now)).toBe(true);
    expect(isWindowInForce({ ...base, starts_at: at('2026-12-09T13:00:00Z') }, now)).toBe(false);
    expect(isWindowInForce({ ...base, ends_at: now }, now)).toBe(false);
    expect(isWindowInForce({ ...base, ends_at: at('2026-12-09T12:00:01Z') }, now)).toBe(true);
    expect(isWindowInForce({ ...base, cancelled_at: at('2026-12-09T11:30:00Z') }, now)).toBe(false);
  });
});

describe('rule 7: which flag PATCH runs at once', () => {
  const kill = { is_kill_switch: true, enabled: true };
  test('only enabled: false alone on an enabled kill switch', () => {
    expect(flagPatchKind(kill, { enabled: false })).toBe('kill');
    expect(flagPatchKind(kill, { enabled: false, rollout_percent: 0 })).toBe('approval');
    expect(flagPatchKind(kill, { enabled: true })).toBe('approval');
    expect(flagPatchKind({ ...kill, enabled: false }, { enabled: false })).toBe('approval');
    expect(flagPatchKind({ ...kill, is_kill_switch: false }, { enabled: false })).toBe('approval');
  });
});

describe('GAP-MOD02-20: the devices a version pair leaves behind', () => {
  test('counts and shares; unparseable versions count as devices only', () => {
    const preview = versionPreview(
      [
        { app_version: '1.0.0', devices: 2 },
        { app_version: '1.1.0', devices: 3 },
        { app_version: '1.2.0', devices: 4 },
        { app_version: null, devices: 1 },
        { app_version: 'beta', devices: 2 },
      ],
      '1.1.0',
      '1.2.0',
    );
    expect(preview).toEqual({
      devices: 12,
      below_min_supported: 2,
      below_latest: 5,
      share_below_min_supported: 0.1667,
      share_below_latest: 0.4167,
    });
  });

  test('no devices: null shares', () => {
    expect(versionPreview([], '1.0.0', '1.0.0')).toEqual({
      devices: 0,
      below_min_supported: 0,
      below_latest: 0,
      share_below_min_supported: null,
      share_below_latest: null,
    });
  });
});

describe('cursors', () => {
  test('round trip, and refused for another list, size or shape', () => {
    const cursor = encodeCursor('flags', ['a.b']);
    expect(decodeCursor('flags', 1, cursor)).toEqual(['a.b']);
    expect(() => decodeCursor('remote:', 1, cursor)).toThrow(BadCursorError);
    expect(() => decodeCursor('flags', 2, cursor)).toThrow(BadCursorError);
    expect(() => decodeCursor('flags', 1, 'not json')).toThrow(BadCursorError);
    const bad = Buffer.from(JSON.stringify({ l: 'flags', v: [null] })).toString('base64url');
    expect(() => decodeCursor('flags', 1, bad)).toThrow(BadCursorError);
  });
});
