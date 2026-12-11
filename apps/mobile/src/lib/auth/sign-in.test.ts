import { unsignedApi } from './session';
import {
  channelsInOrder,
  cleanCode,
  clock,
  createSignInCalls,
  isCompleteCode,
  minutesUntil,
  signInCalls,
} from './sign-in';
import { AppError } from '../errors';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// MOD-03-MOB-06: the three sign-in calls before a session exists, against a stand-in `POST`.
const AT = '2026-12-11T10:00:00.000Z';
const LATER = '2026-12-11T10:15:00.000Z';
const SIGNED_IN = {
  status: 'signed_in',
  token_type: 'Bearer',
  access_token: 'access-1',
  access_token_expires_at: AT,
  refresh_token: 'refresh-1',
  refresh_token_expires_at: LATER,
  account_status: 'active',
  onboarding_step: null,
  new_device: true,
};
const DEVICE = { device_id: '0190f0f0-0000-7000-8000-000000000001', device: { model: 'iPhone' } };

const calls = (answers: Record<string, unknown>) => {
  const sent: { path: string; body: unknown }[] = [];
  const post = jest.fn((path: string, init: { body: unknown }) => {
    sent.push({ path, body: init.body });
    const answer = answers[path];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ data: answer });
  });
  return { sent, api: createSignInCalls(post, () => Promise.resolve(DEVICE)) };
};

describe('sign-in calls', () => {
  it('a known device signs in: the e-mail trimmed, the device sent, the pair for the session', async () => {
    const { sent, api } = calls({ '/v1/auth/password/login': SIGNED_IN });
    await expect(api.login('  ada@example.test ', 'secret pass')).resolves.toEqual({
      kind: 'signed_in',
      newDevice: true,
      pair: {
        token_type: 'Bearer',
        access_token: 'access-1',
        access_token_expires_at: AT,
        refresh_token: 'refresh-1',
        refresh_token_expires_at: LATER,
      },
    });
    expect(sent).toEqual([
      {
        path: '/v1/auth/password/login',
        body: { email: 'ada@example.test', password: 'secret pass', ...DEVICE },
      },
    ]);
  });

  it('an unseen device asks for a code, with the channels the API offers', async () => {
    const { api } = calls({
      '/v1/auth/password/login': {
        status: 'device_confirmation_required',
        pending_token: 'pending-1',
        pending_token_expires_at: LATER,
        channels: ['email', 'sms'],
      },
    });
    await expect(api.login('ada@example.test', 'p')).resolves.toEqual({
      kind: 'confirm_device',
      pendingToken: 'pending-1',
      pendingExpiresAt: LATER,
      channels: ['email', 'sms'],
    });
  });

  it('device start and verify send the pending token; verify returns the pair', async () => {
    const code = { destination_hint: '+234 ••• ••• 4521', resend_at: AT, expires_at: LATER };
    const { sent, api } = calls({
      '/v1/auth/device/start': code,
      '/v1/auth/device/verify': { ...SIGNED_IN, new_device: false },
    });
    await expect(api.startDevice('pending-1', 'sms')).resolves.toEqual(code);
    await expect(api.verifyDevice('pending-1', '123456')).resolves.toMatchObject({
      kind: 'signed_in',
      newDevice: false,
    });
    expect(sent.map(({ body }) => body)).toEqual([
      { pending_token: 'pending-1', channel: 'sms' },
      { pending_token: 'pending-1', code: '123456' },
    ]);
  });

  it('an answer that does not match the contract, or has no refresh token, is bad_response', async () => {
    const { api } = calls({
      '/v1/auth/password/login': { status: 'something_else' },
      '/v1/auth/device/verify': { ...SIGNED_IN, refresh_token: undefined },
    });
    await expect(api.login('a@example.test', 'p')).rejects.toMatchObject({
      reason: 'bad_response',
    });
    await expect(api.verifyDevice('t', '123456')).rejects.toMatchObject({ reason: 'bad_response' });
  });

  it('a refusal reaches the screen as the AppError the client threw', async () => {
    const refused = new AppError({
      reason: 'code_wrong',
      status: 422,
      requestId: 'req-1',
      retry: 'never',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
      triesLeft: 2,
    });
    const { api } = calls({ '/v1/auth/device/verify': refused });
    await expect(api.verifyDevice('t', '000000')).rejects.toMatchObject({ triesLeft: 2 });
  });
});

describe('sign-in rules', () => {
  it('lists channels in the board order, only those offered', () => {
    expect(channelsInOrder(['voice', 'email', 'sms'])).toEqual(['sms', 'email', 'voice']);
  });

  it('counts whole minutes, never below one, and shows a clock never below 0:00', () => {
    const now = new Date(AT).getTime();
    expect(minutesUntil(LATER, now)).toBe(15);
    expect(minutesUntil(AT, now)).toBe(1);
    expect(clock(892_000)).toBe('14:52');
    expect(clock(-5)).toBe('0:00');
  });

  it('takes six digits, dropping the spaces and dashes a paste brings', () => {
    expect(cleanCode('48 29-13 7')).toBe('482913');
    expect(isCompleteCode('482913')).toBe(true);
    expect(isCompleteCode('48291')).toBe(false);
    expect(isCompleteCode('48291a')).toBe(false);
  });
});

describe("the app's sign-in calls", () => {
  it('go out on the unsigned member client (no member token yet)', async () => {
    const post = jest
      .spyOn(unsignedApi, 'POST')
      .mockResolvedValue({
        data: { destination_hint: 'h', resend_at: AT, expires_at: LATER },
      } as never);
    await expect(signInCalls.startDevice('pending-1', 'email')).resolves.toMatchObject({
      destination_hint: 'h',
    });
    expect(post).toHaveBeenCalledWith('/v1/auth/device/start', {
      body: { pending_token: 'pending-1', channel: 'email' },
    });
  });
});
