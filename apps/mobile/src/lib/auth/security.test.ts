import { MEMBER_ROLE_VALUES } from '@1minitman/contracts';
import { AppError } from '../errors';
import {
  ACTIVE_NOW_MS,
  createSecurityCalls,
  HINT_MAX,
  isSignInId,
  lastUsed,
  linkHint,
  securityCalls,
  unknownDeviceKey,
  type SignedClient,
} from './security';
import { createOverlayTranslator } from '../catalogue';
import { api } from '../api';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// MOD-03-MOB-08: PM5, PM6 and PM7's calls on a stand-in signed client.
const ROLE = MEMBER_ROLE_VALUES[0];
const ID = '0190f0f0-0000-7000-8000-0000000000a1';
const AT = '2026-12-12T10:00:00.000Z';
const SESSION = {
  id: ID,
  auth_method: 'password',
  created_at: AT,
  last_used_at: AT,
  city: 'Lagos',
  device: { platform: 'ios', model: 'iPhone 15' },
  current: true,
};
const refusal = (reason: string) =>
  new AppError({
    reason,
    status: 403,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const client = (
  answers: Record<string, unknown> = {},
  failures: Record<string, AppError[]> = {},
) => {
  const sent: { verb: string; path: string; init?: unknown }[] = [];
  const verb =
    (name: string) =>
    (path: string, init?: unknown): Promise<{ data?: unknown }> => {
      sent.push({ verb: name, path, ...(init === undefined ? {} : { init }) });
      const queued = failures[`${name} ${path}`];
      const failure = queued?.shift();
      if (failure) return Promise.reject(failure);
      return Promise.resolve({ data: answers[`${name} ${path}`] });
    };
  const made: SignedClient = {
    GET: verb('GET'),
    PUT: verb('PUT'),
    POST: verb('POST'),
    DELETE: verb('DELETE'),
  };
  return { calls: createSecurityCalls(made), sent };
};

describe('the security calls', () => {
  it("read the account's e-mail and whether it is verified", async () => {
    const me = (verifiedAt: string | null) => ({
      id: ID,
      email: 'ada@example.test',
      email_verified_at: verifiedAt,
      first_name: 'Ada',
      last_name: null,
      status: 'active',
      role: ROLE,
      plan: 'free',
      is_verified: false,
      onboarding_step: 10,
      onboarding_completed_at: AT,
      locale: 'en',
      country: null,
      // MOD-04-API-01 (#381): GET /v1/me also answers the profile, media, prompts and upgrade steps.
      profile: null,
      media: [],
      prompts: { count: 0, positions: [] },
      upgrade_progress: { premium: [], gold: [] },
      // P-0729 (#703): D2's own status.
      presence_pref: 'online',
      status_note: null,
      // P-0882 (TRX-035): the tab badges' counts.
      unread: { chats: 0, likes: 0, activity: 0, requests: 0 },
    });
    await expect(client({ 'GET /v1/me': me(AT) }).calls.email()).resolves.toEqual({
      email: 'ada@example.test',
      verified: true,
    });
    await expect(client({ 'GET /v1/me': me(null) }).calls.email()).resolves.toEqual({
      email: 'ada@example.test',
      verified: false,
    });
    await expect(client({ 'GET /v1/me': { id: ID } }).calls.email()).rejects.toMatchObject({
      reason: 'bad_response',
    });
  });

  it('list the live sessions', async () => {
    const { calls, sent } = client({ 'GET /v1/me/sessions': { items: [SESSION] } });
    await expect(calls.sessions()).resolves.toEqual([SESSION]);
    expect(sent).toEqual([{ verb: 'GET', path: '/v1/me/sessions' }]);
  });

  it('sign out one session by its id, or every other one', async () => {
    const { calls, sent } = client();
    await calls.endSession(ID);
    await calls.endOtherSessions();
    expect(sent).toEqual([
      { verb: 'DELETE', path: '/v1/me/sessions/{id}', init: { params: { path: { id: ID } } } },
      { verb: 'POST', path: '/v1/auth/logout-others' },
    ]);
  });

  it('change the password with the three fields the API takes', async () => {
    const { calls, sent } = client();
    await calls.changePassword('old-one', 'Suya&Sunsets2026', true);
    expect(sent).toEqual([
      {
        verb: 'PUT',
        path: '/v1/me/password',
        init: {
          body: {
            current_password: 'old-one',
            new_password: 'Suya&Sunsets2026',
            sign_out_others: true,
          },
        },
      },
    ]);
  });

  it('outside the re-auth window: re-authenticate with the current password once, then retry', async () => {
    const { calls, sent } = client({}, { 'PUT /v1/me/password': [refusal('reauth_required')] });
    await calls.changePassword('old-one', 'new-one', false);
    expect(sent.map((call) => `${call.verb} ${call.path}`)).toEqual([
      'PUT /v1/me/password',
      'POST /v1/auth/reauth',
      'PUT /v1/me/password',
    ]);
    expect(sent[1]?.init).toEqual({ body: { password: 'old-one' } });
  });

  it('any other refusal, or a second re-auth refusal, is the screen’s', async () => {
    const wrong = client({}, { 'PUT /v1/me/password': [refusal('invalid_credentials')] });
    await expect(wrong.calls.changePassword('x', 'y', true)).rejects.toMatchObject({
      reason: 'invalid_credentials',
    });
    expect(wrong.sent).toHaveLength(1);
    const twice = client(
      {},
      { 'PUT /v1/me/password': [refusal('reauth_required'), refusal('reauth_required')] },
    );
    await expect(twice.calls.changePassword('x', 'y', true)).rejects.toMatchObject({
      reason: 'reauth_required',
    });
    expect(twice.sent).toHaveLength(3);
    const offline = client({}, { 'PUT /v1/me/password': [new Error('offline') as AppError] });
    await expect(offline.calls.changePassword('x', 'y', true)).rejects.toThrow('offline');
  });

  it('answer a new sign-in by its id', async () => {
    const { calls, sent } = client();
    await calls.answerSignIn(ID, 'not_me');
    expect(sent).toEqual([
      {
        verb: 'POST',
        path: '/v1/me/security/sign-ins/{id}/answer',
        init: { params: { path: { id: ID } }, body: { answer: 'not_me' } },
      },
    ]);
  });

  it('go out on the signed member client', async () => {
    const get = jest.spyOn(api, 'GET').mockResolvedValue({ data: { items: [] } } as never);
    await expect(securityCalls.sessions()).resolves.toEqual([]);
    expect(get).toHaveBeenCalledWith('/v1/me/sessions');
  });
});

describe('security rules', () => {
  it('a sign-in id from a link must be well formed', () => {
    expect(isSignInId(ID)).toBe(true);
    expect(isSignInId(ID.toUpperCase())).toBe(true);
    for (const bad of ['', 'abc', `${ID}x`, ' ' + ID, undefined, 7, ['a']]) {
      expect(isSignInId(bad)).toBe(false);
    }
  });

  it("a link's hint is plain, folded and capped; nothing left is null", () => {
    expect(linkHint('  Tecno\u0000 Spark\n\t10 ')).toBe('Tecno Spark 10');
    expect(linkHint('a\u009fb')).toBe('a b');
    expect(linkHint('<b>Abuja</b>')).toBe('<b>Abuja</b>');
    expect(linkHint('x'.repeat(200))).toHaveLength(HINT_MAX);
    expect(linkHint('\u0001\u0002 ')).toBeNull();
    expect(linkHint(undefined)).toBeNull();
    expect(linkHint(['a'])).toBeNull();
  });

  it('a device with no model is named by platform, with the N18 words', () => {
    expect(unknownDeviceKey({ platform: 'ios', model: null })).toBe('n18.device.unknown.ios');
    expect(unknownDeviceKey({ platform: 'android', model: null })).toBe(
      'n18.device.unknown.android',
    );
    expect(unknownDeviceKey({ platform: 'web', model: null })).toBe('n18.device.unknown.other');
    expect(unknownDeviceKey(null)).toBe('n18.device.unknown.other');
  });

  // The app's English words: what a key resolves to with no overlay (P-1004).
  const t = createOverlayTranslator('en', undefined);

  it('last used: "active now" within five minutes, else a relative time', () => {
    const now = new Date(AT).getTime();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    expect(lastUsed(ago(ACTIVE_NOW_MS - 1), now, 'en', t)).toBeNull();
    expect(lastUsed(ago(20 * 60_000), now, 'en', t)).toBe('20 minutes ago');
    expect(lastUsed(ago(2 * 3_600_000), now, 'en', t)).toBe('2 hours ago');
    expect(lastUsed(ago(3 * 86_400_000), now, 'en', t)).toBe('3 days ago');
    expect(lastUsed(ago(86_400_000), now, 'en', t)).toBe('yesterday');
    // Naija Pidgin has no Intl data: English is used.
    expect(lastUsed(ago(2 * 3_600_000), now, 'pcm', t)).toBe('2 hours ago');
    expect(lastUsed(ago(2 * 3_600_000), now, 'fr', t)).toBe('il y a 2 heures');
  });
});
