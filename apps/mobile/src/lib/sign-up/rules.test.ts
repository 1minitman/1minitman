import { AppError } from '../errors';
import {
  charCount,
  codeRefusal,
  emailRefusal,
  fieldCode,
  formatCountdown,
  lifetimeMinutes,
  looksLikeEmail,
  nameRefusal,
  nicknameContact,
  nicknameRefusal,
  passwordRefusal,
  passwordStrength,
  resendAfterRefusal,
  secondsUntil,
} from './rules';

const refused = (
  reason: string,
  extra: Partial<ConstructorParameters<typeof AppError>[0]> = {},
): AppError =>
  new AppError({
    reason,
    status: 422,
    requestId: 'req_12345678',
    retry: 'fix',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
    ...extra,
  });

const field = (path: string, code: string) =>
  refused('validation', { fields: [{ path, code, message: 'x' }] as AppError['fields'] });

const NOW = Date.parse('2026-12-11T10:00:00.000Z');

describe('time', () => {
  it('counts whole seconds until a time, and 0 once it has passed or cannot be read', () => {
    expect(secondsUntil('2026-12-11T10:00:47.200Z', NOW)).toBe(48);
    expect(secondsUntil('2026-12-11T09:59:00.000Z', NOW)).toBe(0);
    expect(secondsUntil('not a time', NOW)).toBe(0);
    expect(secondsUntil(null, NOW)).toBe(0);
  });

  it('draws a countdown as the boards do', () => {
    expect(formatCountdown(48)).toBe('0:48');
    expect(formatCountdown(65)).toBe('1:05');
    expect(formatCountdown(900)).toBe('15:00');
    expect(formatCountdown(-3)).toBe('0:00');
  });

  it('reads the code lifetime from expires_at, rounded and never under a minute', () => {
    expect(lifetimeMinutes('2026-12-11T10:09:59.000Z', NOW)).toBe(10);
    expect(lifetimeMinutes('2026-12-11T10:05:00.000Z', NOW)).toBe(5);
    expect(lifetimeMinutes('2026-12-11T10:00:10.000Z', NOW)).toBe(1);
  });
});

describe('charCount', () => {
  it('counts what people see, so an emoji is one', () => {
    expect(charCount('Ada😀')).toBe(4);
  });
});

describe('E1', () => {
  it.each([
    ['ada@example.com', true],
    ['  ada@example.co.uk ', true],
    ['ada@example', false],
    ['ada.example.com', false],
    ['a@b@c.com', false],
    ['@example.com', false],
    ['ada@exa mple.com', false],
    ['', false],
    [`${'a'.repeat(250)}@b.co`, false],
  ])('checks only the shape of %s', (value, ok) => {
    expect(looksLikeEmail(value)).toBe(ok);
  });

  it('maps a disposable domain to "temporary email" and a bad shape to its own message', () => {
    expect(emailRefusal(field('email', 'disposable_email'))).toBe('temporary');
    expect(emailRefusal(field('email', 'invalid_format'))).toBe('invalid');
    expect(emailRefusal(field('device_id', 'invalid_format'))).toBe('other');
    expect(emailRefusal(refused('registration_closed'))).toBe('other');
  });

  it('finds the code of a field, or null', () => {
    expect(fieldCode(field('email', 'invalid_format'), 'email')).toBe('invalid_format');
    expect(fieldCode(field('email', 'invalid_format'), 'code')).toBeNull();
  });
});

describe('E2', () => {
  it('takes the tries left from a wrong code and the end of a lock', () => {
    expect(codeRefusal(refused('code_wrong', { triesLeft: 4 }))).toEqual({
      kind: 'wrong',
      triesLeft: 4,
    });
    expect(codeRefusal(refused('code_wrong'))).toEqual({ kind: 'wrong', triesLeft: null });
    const until = '2026-12-11T10:15:00.000Z';
    expect(codeRefusal(refused('locked', { until }))).toEqual({ kind: 'locked', until });
    expect(codeRefusal(refused('code_expired'))).toEqual({ kind: 'other' });
  });

  it('knows when a refused resend may be tried again', () => {
    const until = '2026-12-11T10:00:30.000Z';
    expect(resendAfterRefusal(refused('cooldown', { until }), NOW)).toBe(until);
    expect(resendAfterRefusal(refused('cooldown'), NOW)).toBeNull();
    expect(resendAfterRefusal(refused('rate_limited', { retryAfterSeconds: 120 }), NOW)).toBe(
      '2026-12-11T10:02:00.000Z',
    );
    expect(resendAfterRefusal(refused('rate_limited'), NOW)).toBeNull();
    expect(resendAfterRefusal(refused('dependency_unavailable'), NOW)).toBeNull();
  });
});

describe('E3', () => {
  it.each([
    ['reserved', 'reserved'],
    ['not_allowed', 'reserved'],
    ['contact_details', 'letters'],
    ['invalid_format', 'letters'],
    ['too_long', 'other'],
  ])('maps a first name refused as %s', (code, state) => {
    expect(nameRefusal(field('first_name', code))).toBe(state);
  });

  it('leaves other refusals to the error module', () => {
    expect(nameRefusal(refused('illegal_state'))).toBe('other');
  });
});

describe('E5', () => {
  it('maps the password refusals', () => {
    expect(passwordRefusal(field('password', 'breached'))).toBe('breached');
    expect(passwordRefusal(field('password', 'too_short'))).toBe('too_short');
    expect(passwordRefusal(field('password', 'too_long'))).toBe('other');
    expect(passwordRefusal(refused('session_expired'))).toBe('other');
  });

  it('rates by kinds of character, and below a known minimum as too weak', () => {
    expect(passwordStrength('', 8)).toBeNull();
    expect(passwordStrength('Ab1!', 8)).toBe('too_weak');
    expect(passwordStrength('abcdefgh', null)).toBe('too_weak');
    expect(passwordStrength('abcdefg1', null)).toBe('weak');
    expect(passwordStrength('Abcdefg1', 8)).toBe('good');
    expect(passwordStrength('Abcdef1!', 8)).toBe('strong');
  });
});

describe('E4', () => {
  it.each([
    ['Ada', null],
    ['0803 123 4567', 'phone'],
    ['call 0803-12345', 'phone'],
    ['1234', null],
    ['ada@mail', 'handle'],
    ['@ada', 'handle'],
    ['www.ada', 'handle'],
    ['https://x', 'handle'],
    ['ada.com', 'handle'],
    ['ada.ng!', 'handle'],
    ['ada.common', null],
  ])('mirrors the contact rule for %s', (nickname, kind) => {
    expect(nicknameContact(nickname)).toBe(kind);
  });

  it('maps the nickname refusals, choosing the contact message by what was typed', () => {
    expect(nicknameRefusal(field('nickname', 'contact_details'), '0803 123 4567')).toBe('phone');
    expect(nicknameRefusal(field('nickname', 'contact_details'), '@ada')).toBe('handle');
    expect(nicknameRefusal(field('nickname', 'contact_details'), 'Ada')).toBe('handle');
    expect(nicknameRefusal(field('nickname', 'too_short'), 'A')).toBe('too_short');
    expect(nicknameRefusal(field('nickname', 'too_long'), 'A')).toBe('too_long');
    expect(nicknameRefusal(field('nickname', 'reserved'), 'Admin')).toBe('reserved');
    expect(nicknameRefusal(field('nickname', 'not_allowed'), 'X')).toBe('reserved');
    expect(nicknameRefusal(field('nickname', 'required'), '')).toBe('other');
    expect(nicknameRefusal(refused('nickname_unavailable'), 'Ada')).toBe('other');
  });
});
