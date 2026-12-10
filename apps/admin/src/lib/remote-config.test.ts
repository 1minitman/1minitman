import { AdminRemoteConfigPutSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import {
  diffRows,
  parseValue,
  putBody,
  sameValue,
  valueErrors,
  valueHint,
  valueText,
  valueWithUnit,
  type RemoteKey,
} from './remote-config';

const row = (change: Partial<RemoteKey> = {}): RemoteKey => ({
  key: 'checkin.response_minutes',
  value: 15,
  value_type: 'int',
  description: 'Minutes a member has to answer a date check-in.',
  is_public: true,
  source_ref: null,
  version: 1,
  permission_key: 'config.remote',
  min_value: 5,
  max_value: 60,
  unit: 'minutes',
  group_key: null,
  updated_by: null,
  updated_at: '2026-07-01T00:00:00.000Z',
  ...change,
});

const REASON = 'Members in traffic need longer to reply.';

describe('values as text', () => {
  test('a value is written as JSON, with its unit when it has one', () => {
    expect(valueText(15)).toBe('15');
    expect(valueText('23:00')).toBe('"23:00"');
    expect(valueText({ a: 1 })).toBe('{"a":1}');
    expect(valueText(undefined)).toBe('null');
    expect(valueWithUnit(row())).toBe('15 minutes');
    expect(valueWithUnit(row({ unit: null }))).toBe('15');
  });

  test('the hint names the type, the range and the unit the key has', () => {
    expect(valueHint(row())).toBe('A whole number. From 5 to 60. In minutes.');
    expect(valueHint(row({ max_value: null, unit: null }))).toBe('A whole number. At least 5.');
    expect(valueHint(row({ min_value: null, unit: null, value_type: 'number' }))).toBe(
      'A number. At most 60.',
    );
    expect(
      valueHint(row({ min_value: null, max_value: null, unit: null, value_type: 'bool' })),
    ).toBe('true or false.');
    expect(
      valueHint(row({ min_value: null, max_value: null, unit: null, value_type: 'string' })),
    ).toBe('Text in double quotes.');
    expect(
      valueHint(row({ min_value: null, max_value: null, unit: null, value_type: 'json' })),
    ).toBe('An object or a list.');
  });
});

describe('parseValue: the API checks (remoteValueProblem), before a request', () => {
  test('text that is not JSON is refused', () => {
    expect(parseValue('twenty', row())).toEqual({ ok: false, message: 'admin.remote.error_json' });
  });

  test('null clears any key to the apps default (rule 2)', () => {
    expect(parseValue('null', row())).toEqual({ ok: true, value: null });
    expect(parseValue('null', row({ value_type: 'json' }))).toEqual({ ok: true, value: null });
  });

  test('each type takes only its own kind of value', () => {
    expect(parseValue('20', row())).toEqual({ ok: true, value: 20 });
    expect(parseValue('20.5', row()).ok).toBe(false);
    expect(parseValue('"20"', row()).ok).toBe(false);
    const number = row({ value_type: 'number' });
    expect(parseValue('20.5', number)).toEqual({ ok: true, value: 20.5 });
    expect(parseValue('"x"', number)).toEqual({ ok: false, message: 'admin.remote.error_number' });
    const bool = row({ value_type: 'bool', min_value: null, max_value: null });
    expect(parseValue('true', bool)).toEqual({ ok: true, value: true });
    expect(parseValue('1', bool)).toEqual({ ok: false, message: 'admin.remote.error_bool' });
    const text = row({ value_type: 'string', min_value: null, max_value: null });
    expect(parseValue('"23:00"', text)).toEqual({ ok: true, value: '23:00' });
    expect(parseValue('23', text)).toEqual({ ok: false, message: 'admin.remote.error_string' });
    const json = row({ value_type: 'json', min_value: null, max_value: null });
    expect(parseValue('{"a":1}', json)).toEqual({ ok: true, value: { a: 1 } });
    expect(parseValue('[1]', json)).toEqual({ ok: true, value: [1] });
    expect(parseValue('"x"', json)).toEqual({ ok: false, message: 'admin.remote.error_object' });
  });

  test('a number outside the key range is refused, at both ends', () => {
    expect(parseValue('4', row())).toEqual({ ok: false, message: 'admin.remote.error_range' });
    expect(parseValue('61', row())).toEqual({ ok: false, message: 'admin.remote.error_range' });
    expect(parseValue('5', row()).ok).toBe(true);
    expect(parseValue('60', row()).ok).toBe(true);
    expect(parseValue('1000', row({ min_value: null, max_value: null })).ok).toBe(true);
  });
});

describe('sameValue', () => {
  test('ignores spacing and key order, not content', () => {
    expect(sameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue({ a: 1 }, { a: 1, b: 1 })).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(sameValue([1], [1, 2])).toBe(false);
    expect(sameValue([1], { 0: 1 })).toBe(false);
    expect(sameValue(15, 15)).toBe(true);
    expect(sameValue(null, {})).toBe(false);
  });
});

describe('valueErrors and the request body', () => {
  test('a new value in range with a reason has nothing to fix', () => {
    expect(valueErrors('20', REASON, row())).toEqual([]);
  });

  test('the same value, a bad value and a short reason are each named', () => {
    expect(valueErrors(' 15 ', REASON, row())).toEqual([
      { field: 'value', message: 'admin.remote.error_unchanged' },
    ]);
    expect(valueErrors('x', 'shrt', row())).toEqual([
      { field: 'value', message: 'admin.remote.error_json' },
      { field: 'reason', message: 'admin.builder.error_reason' },
    ]);
  });

  test('the body is the value and the trimmed reason, which the contract takes', () => {
    const body = putBody(20, `  ${REASON}  `);
    expect(body).toEqual({ value: 20, reason: REASON });
    expect(AdminRemoteConfigPutSchema.safeParse(body).success).toBe(true);
    expect(AdminRemoteConfigPutSchema.safeParse(putBody(null, REASON)).success).toBe(true);
  });

  test('"Compare versions" is one row, live value before and draft after', () => {
    expect(diffRows('checkin.response_minutes', 15, 20)).toEqual([
      {
        field: 'checkin.response_minutes',
        path: 'checkin.response_minutes',
        before: '15',
        after: '20',
      },
    ]);
  });
});
