import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { useSignUpStore } from '@/stores/sign-up';
import { appInfo } from '../app-info';
import { MEMBER_ROLE_VALUES } from '@1minitman/contracts';
import {
  realSetUpRoute,
  routeForStep,
  saveNickname,
  saveStep,
  sendCode,
  tokenPairOf,
  verifyCode,
} from './calls';

jest.mock('../auth/device', () => ({
  signInDevice: jest.fn(() =>
    Promise.resolve({
      device_id: 'device-0001',
      device: { model: 'iPhone 15', os_version: 'iOS 18.2' },
    }),
  ),
}));

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let fetchMock: jest.SpyInstance;
const answer = (response: Response) =>
  (fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response));
const sent = async () => {
  const request = fetchMock.mock.calls[0]?.[0] as Request;
  const text = await request.clone().text();
  return {
    method: request.method,
    path: new URL(request.url).pathname,
    platform: request.headers.get('x-client-platform'),
    body: text ? (JSON.parse(text) as unknown) : null,
  };
};

const member = {
  id: '0190a000-0000-7000-8000-000000000352',
  status: 'onboarding' as const,
  onboarding_step: 3,
  onboarding_completed_at: null,
  locale: 'en' as const,
};

afterEach(() => {
  jest.restoreAllMocks();
  useSignUpStore.getState().clear();
  useSessionStore.getState().clear();
  usePreferencesStore.getState().setLocale('en');
});

describe('sendCode', () => {
  // `email/start` takes the device id only, so the details `signInDevice()` gives stay out.
  it('posts email/start with the device id and language, and keeps the times for E2', async () => {
    usePreferencesStore.getState().setLocale('pcm');
    answer(
      json(202, {
        resend_at: '2026-12-11T10:01:00.000Z',
        expires_at: '2026-12-11T10:10:00.000Z',
      }),
    );
    await sendCode(' ada@example.com ', () => Date.parse('2026-12-11T10:00:00.000Z'));

    expect(await sent()).toEqual({
      method: 'POST',
      path: '/v1/auth/email/start',
      platform: 'ios',
      body: { email: 'ada@example.com', device_id: 'device-0001', locale: 'pcm' },
    });
    expect(useSignUpStore.getState().sent).toEqual({
      email: 'ada@example.com',
      resendAt: '2026-12-11T10:01:00.000Z',
      expiresAt: '2026-12-11T10:10:00.000Z',
      minutes: 10,
    });
  });

  it('refuses to run on a platform the sign-up calls cannot name', async () => {
    const platform = jest.replaceProperty(appInfo, 'platform', undefined);
    await expect(sendCode('ada@example.com')).rejects.toThrow('iOS or Android only');
    platform.restore();
  });
});

describe('verifyCode', () => {
  it('posts email/verify with the whole device result and reads the outcome', async () => {
    answer(json(200, { outcome: 'account_exists' }));
    await expect(verifyCode('ada@example.com', '123456')).resolves.toEqual({
      outcome: 'account_exists',
    });
    expect(await sent()).toMatchObject({
      path: '/v1/auth/email/verify',
      body: {
        email: 'ada@example.com',
        code: '123456',
        device_id: 'device-0001',
        device: { model: 'iPhone 15', os_version: 'iOS 18.2' },
        locale: 'en',
      },
    });
  });

  it('takes the whole token pair, and calls anything less a bad response', () => {
    const pair = {
      token_type: 'Bearer',
      access_token: 'a',
      access_token_expires_at: '2026-12-11T10:15:00.000Z',
      refresh_token: 'r',
      refresh_token_expires_at: '2027-01-10T10:00:00.000Z',
    };
    expect(tokenPairOf(pair)).toEqual(pair);
    expect(() => tokenPairOf({ ...pair, refresh_token: undefined })).toThrow('bad_response');
  });
});

describe('saveStep', () => {
  it('patches the step and moves the member to the step the API answers', async () => {
    useSessionStore.getState().setMember(member);
    answer(json(200, { onboarding_step: 4 }));
    await expect(saveStep({ step: 'name', first_name: 'Ada', last_name: null })).resolves.toBe(4);

    expect(await sent()).toMatchObject({
      method: 'PATCH',
      path: '/v1/me/onboarding',
      body: { step: 'name', first_name: 'Ada', last_name: null },
    });
    expect(useSessionStore.getState().member?.onboarding_step).toBe(4);
  });

  it('answers the step even with no member in the store', async () => {
    answer(json(200, { onboarding_step: 5 }));
    await expect(saveStep({ step: 'password', password: 'pw' })).resolves.toBe(5);
    expect(useSessionStore.getState().member).toBeNull();
  });
});

describe('saveNickname', () => {
  it('puts the nickname', async () => {
    answer(new Response(null, { status: 204 }));
    await saveNickname('Ada');
    expect(await sent()).toMatchObject({
      method: 'PUT',
      path: '/v1/me/nickname',
      body: { nickname: 'Ada' },
    });
  });
});

describe('realSetUpRoute (P-1011, M2)', () => {
  const me = (status: 'onboarding' | 'active', step: number) => ({
    id: member.id,
    email: 'ada@example.test',
    email_verified_at: '2026-12-12T10:00:00.000Z',
    first_name: 'Ada',
    last_name: null,
    status,
    role: MEMBER_ROLE_VALUES[0],
    plan: 'free',
    is_verified: false,
    onboarding_step: step,
    onboarding_completed_at: status === 'active' ? '2026-12-12T10:00:00.000Z' : null,
    locale: 'en',
    country: null,
    profile: null,
    media: [],
    prompts: { count: 0, positions: [] },
    upgrade_progress: { premium: [], gold: [] },
    presence_pref: 'online',
    status_note: null,
    unread: { chats: 0, likes: 0, activity: 0, requests: 0 },
  });

  it('reads the member again, brings the session up to date and opens the real step', async () => {
    useSessionStore.getState().setMember({ ...member, onboarding_step: 5 });
    answer(json(200, me('onboarding', 9)));
    await expect(realSetUpRoute()).resolves.toBe('/rules');
    expect(await sent()).toMatchObject({ method: 'GET', path: '/v1/me' });
    expect(useSessionStore.getState().member?.onboarding_step).toBe(9);
  });

  it('set-up already complete: home', async () => {
    useSessionStore.getState().setMember(member);
    answer(json(200, me('active', 10)));
    await expect(realSetUpRoute()).resolves.toBe('/specs');
    expect(useSessionStore.getState().member?.status).toBe('active');
  });
});

describe('routeForStep', () => {
  it('opens E3 and E5, and the fallback for a step not built yet', () => {
    expect(routeForStep(3)).toBe('/name');
    expect(routeForStep(4)).toBe('/password');
    expect(routeForStep(5)).toBe('/birthday');
    expect(routeForStep(10)).toBe('/location');
    // A step with no screen (E2 comes before the account exists): the fallback.
    expect(routeForStep(2)).toBe('/specs');
  });
});
