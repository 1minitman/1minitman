import { describe, expect, test } from 'vitest';
import { toProblem } from './problem';
import {
  isLongEnough,
  newPasswordMessage,
  passwordLength,
  passwordMinLength,
  resetEnded,
} from './reset';

describe('the reset rules (MOD-03-WEB-01b)', () => {
  test('the minimum length comes from the config, or not at all', () => {
    expect(passwordMinLength({ 'auth.password_min_length': 8 })).toBe(8);
    for (const value of [undefined, '8', 0, -1, 7.5, null]) {
      expect(passwordMinLength({ 'auth.password_min_length': value })).toBeUndefined();
    }
    expect(passwordMinLength({})).toBeUndefined();
  });

  test('length counts code points in NFC, as the API does', () => {
    expect(passwordLength('abc')).toBe(3);
    expect(passwordLength('😀😀')).toBe(2);
    expect(passwordLength('é')).toBe(1);
    expect(isLongEnough('1234567', 8)).toBe(false);
    expect(isLongEnough('12345678', 8)).toBe(true);
    expect(isLongEnough('😀😀😀😀😀😀😀😀', 8)).toBe(true);
    expect(isLongEnough('x', undefined)).toBe(true);
    expect(isLongEnough('', undefined)).toBe(false);
  });

  test('a refused new password says why, from the field code', () => {
    const refused = (code: string, path = 'new_password') =>
      toProblem(422, { reason: 'validation', errors: [{ path, code, message: 'x' }] });
    expect(newPasswordMessage(refused('breached'), 8)).toBe(
      'This password has appeared in a data breach. Choose a different one.',
    );
    expect(newPasswordMessage(refused('too_short'), 8)).toBe(
      'New password needs at least 8 characters.',
    );
    const general = newPasswordMessage(toProblem(422, { reason: 'validation' }), 8);
    expect(newPasswordMessage(refused('too_short'), undefined)).toBe(general);
    expect(newPasswordMessage(refused('too_long'), 8)).toBe(general);
    expect(newPasswordMessage(refused('breached', 'reset_token'), 8)).toBe(general);
  });

  test('a spent or expired token or code ends the reset; other refusals do not', () => {
    expect(resetEnded(toProblem(401, { reason: 'unauthenticated' }))).toBe(true);
    expect(resetEnded(toProblem(410, { reason: 'code_expired' }))).toBe(true);
    expect(resetEnded(toProblem(422, { reason: 'validation' }))).toBe(false);
    expect(resetEnded(toProblem(503, { reason: 'dependency_unavailable' }))).toBe(false);
  });

  test('problem field errors are read, and anything malformed is dropped', () => {
    expect(
      toProblem(422, {
        reason: 'validation',
        errors: [
          { path: 'new_password', code: 'breached', message: 'x' },
          { path: 1, code: 'x' },
          null,
          'text',
        ],
      }).fields,
    ).toEqual([{ path: 'new_password', code: 'breached' }]);
    expect(toProblem(422, { reason: 'validation', errors: 'no' }).fields).toBeUndefined();
  });
});
