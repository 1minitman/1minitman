import { AppError } from '../errors';
import {
  createRecoveryCalls,
  newPasswordRefusal,
  recoveryCalls,
  resetTokenEnded,
  toE164,
} from './recovery';
import { unsignedApi } from './session';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// MOD-03-MOB-07: the reset and phone sign-in calls before a session exists, on a stand-in `POST`.
const AT = '2026-12-11T10:00:00.000Z';
const LATER = '2026-12-11T10:10:00.000Z';
const INSTALL = '0190f0f0-0000-7000-8000-000000000001';
const DEVICE = { device_id: INSTALL, device: { model: 'iPhone' } };
const CHALLENGE = '0190f0f0-0000-7000-8000-0000000000c1';
const PAIR = {
  token_type: 'Bearer',
  access_token: 'access-1',
  access_token_expires_at: AT,
  refresh_token: 'refresh-1',
  refresh_token_expires_at: LATER,
};

const calls = (answers: Record<string, unknown>) => {
  const sent: { path: string; body: unknown }[] = [];
  const post = jest.fn((path: string, init: { body: unknown }) => {
    sent.push({ path, body: init.body });
    return Promise.resolve({ data: answers[path] });
  });
  const made = createRecoveryCalls(
    post,
    () => Promise.resolve(DEVICE),
    () => Promise.resolve(INSTALL),
  );
  return { made, sent };
};

const refusal = (reason: string, fields: AppError['fields'] = []) =>
  new AppError({
    reason,
    status: 422,
    requestId: 'req-1',
    retry: 'never',
    fields,
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

describe('the password reset calls', () => {
  it('start with the trimmed address and answer the code timing', async () => {
    const { made, sent } = calls({
      '/v1/auth/password/reset/start': { resend_at: AT, expires_at: LATER },
    });
    await expect(made.startReset(' ada@example.test ')).resolves.toEqual({
      resend_at: AT,
      expires_at: LATER,
    });
    expect(sent).toEqual([
      { path: '/v1/auth/password/reset/start', body: { email: 'ada@example.test' } },
    ]);
  });

  it('verify the code and answer the reset token', async () => {
    const { made, sent } = calls({
      '/v1/auth/password/reset/verify': { reset_token: 'rt-1', reset_token_expires_at: LATER },
    });
    await expect(made.verifyReset('ada@example.test ', '482913')).resolves.toEqual({
      token: 'rt-1',
      expiresAt: LATER,
    });
    expect(sent[0]?.body).toEqual({ email: 'ada@example.test', code: '482913' });
  });

  it('complete with the token and the new password only, and answer the pair', async () => {
    const { made, sent } = calls({ '/v1/auth/password/reset/complete': PAIR });
    await expect(made.completeReset('rt-1', 'Suya&Sunsets2026')).resolves.toMatchObject({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
    });
    expect(sent[0]?.body).toEqual({ reset_token: 'rt-1', new_password: 'Suya&Sunsets2026' });
  });

  it("refuse the web's cookie-mode answer (no refresh token)", async () => {
    const { refresh_token: _left, ...cookieMode } = PAIR;
    const { made } = calls({ '/v1/auth/password/reset/complete': cookieMode });
    await expect(made.completeReset('rt-1', 'x')).rejects.toMatchObject({
      reason: 'bad_response',
    });
  });
});

describe('the phone sign-in calls', () => {
  it('start with the number and the install id, and keep the challenge', async () => {
    const { made, sent } = calls({
      '/v1/auth/phone/start': {
        destination_hint: '•••• 4521',
        resend_at: AT,
        expires_at: LATER,
        challenge_id: CHALLENGE,
      },
    });
    await expect(made.startPhone('+447700900123')).resolves.toMatchObject({
      challenge_id: CHALLENGE,
    });
    expect(sent[0]?.body).toEqual({ e164: '+447700900123', device_id: INSTALL });
  });

  it('verify the code with the device and answer a signed-in result', async () => {
    const { made, sent } = calls({
      '/v1/auth/phone/verify': {
        status: 'signed_in',
        ...PAIR,
        account_status: 'active',
        onboarding_step: null,
        new_device: true,
      },
    });
    await expect(made.verifyPhone(CHALLENGE, '482913')).resolves.toMatchObject({
      kind: 'signed_in',
      newDevice: true,
    });
    expect(sent[0]?.body).toEqual({ challenge_id: CHALLENGE, code: '482913', ...DEVICE });
  });

  it('use the install id and device of this phone by default', async () => {
    const post = jest.fn(() =>
      Promise.resolve({
        data: { destination_hint: 'h', resend_at: AT, expires_at: LATER, challenge_id: CHALLENGE },
      }),
    );
    await createRecoveryCalls(post).startPhone('+447700900123');
    const [, init] = post.mock.calls[0] as unknown as [string, { body: { device_id: string } }];
    expect(typeof init.body.device_id).toBe('string');
  });
});

describe("the app's recovery calls", () => {
  it('go out on the unsigned member client', async () => {
    const post = jest
      .spyOn(unsignedApi, 'POST')
      .mockResolvedValue({ data: { resend_at: AT, expires_at: LATER } } as never);
    await recoveryCalls.startReset('ada@example.test');
    expect(post).toHaveBeenCalledWith('/v1/auth/password/reset/start', {
      body: { email: 'ada@example.test' },
    });
  });
});

describe('recovery rules', () => {
  it.each([
    ['+44 7700 900123', '+447700900123'],
    ['+44 (20) 7946-0000', '+442079460000'],
    ['+1.415.555.0100', '+14155550100'],
    ['07700 900123', null],
    ['+0123456789', null],
    ['+12', null],
    ['', null],
  ])('reads %j as %j', (typed, e164) => {
    expect(toE164(typed)).toBe(e164);
  });

  it("names R3's refusal from the field error on new_password", () => {
    type Code = AppError['fields'][number]['code'];
    const field = (code: Code, path = 'new_password') => [{ path, code, message: 'refused' }];
    // reset/complete reports it on `password` (the shared check), the password change on
    // `new_password`: both are R3's field.
    expect(newPasswordRefusal(refusal('validation', field('breached', 'password')))).toBe(
      'breached',
    );
    expect(newPasswordRefusal(refusal('validation', field('too_short', 'password')))).toBe(
      'too_short',
    );
    expect(newPasswordRefusal(refusal('validation', field('breached')))).toBe('breached');
    expect(newPasswordRefusal(refusal('validation', field('too_short')))).toBe('too_short');
    expect(newPasswordRefusal(refusal('validation', field('too_long')))).toBe('other');
    expect(newPasswordRefusal(refusal('validation', field('breached', 'email')))).toBe('other');
    expect(newPasswordRefusal(refusal('rate_limited', field('breached')))).toBe('other');
  });

  it('knows a spent reset token', () => {
    expect(resetTokenEnded(refusal('unauthenticated'))).toBe(true);
    expect(resetTokenEnded(refusal('validation'))).toBe(false);
  });
});
