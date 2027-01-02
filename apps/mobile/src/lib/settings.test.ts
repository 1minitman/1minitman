import { MEMBER_ROLE_VALUES } from '@1minitman/contracts';
import { api } from './api';
import type { SignedClient } from './auth/security';
import {
  createSettingsCalls,
  linkedProviders,
  phoneHint,
  settingsCalls,
  type SignInMethod,
} from './settings';
import { settingsLink, SETTINGS_LINKS } from './settings-links';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// MOD-03-MOB-08b: D17's calls on a stand-in signed client, and its row rules.
const AT = '2026-12-12T10:00:00.000Z';
const ME = {
  id: '0190f0f0-0000-7000-8000-0000000000a1',
  email: 'ada@example.test',
  email_verified_at: AT,
  first_name: 'Ada',
  last_name: null,
  status: 'active',
  role: MEMBER_ROLE_VALUES[0],
  plan: 'gold',
  is_verified: true,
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
};
const SETTINGS = {
  theme: 'system',
  data_saver: false,
  haptics_enabled: true,
  sounds_enabled: false,
  reduce_motion: null,
  show_active_status: true,
  discreet_mode: false,
  show_plan_ring: true,
  send_read_receipts: true,
  intro_time: 'standard',
  locale: 'en',
  // P-1034 (TRX-810): D17's profile switches.
  show_distance: true,
  incognito: false,
  paused: false,
  paused_at: null,
  // #372's field (TRX-196): the answer parses with it once that merges, and is ignored before.
  coach_tips_done_at: null,
};
// The fields every version of the contract answers (TRX-196 adds the coach's time).
const { coach_tips_done_at: _coach, ...KNOWN } = SETTINGS;
const method = (kind: SignInMethod['method'], extra: Partial<SignInMethod> = {}): SignInMethod => ({
  method: kind,
  added_at: AT,
  removable: true,
  ...extra,
});

const client = (answers: Record<string, unknown>) => {
  const sent: { verb: string; path: string; init?: unknown }[] = [];
  const verb = (name: string) => (path: string, init?: unknown) => {
    sent.push({ verb: name, path, ...(init === undefined ? {} : { init }) });
    return Promise.resolve({ data: answers[`${name} ${path}`] });
  };
  const made: SignedClient = {
    GET: verb('GET'),
    PUT: verb('PUT'),
    POST: verb('POST'),
    DELETE: verb('DELETE'),
  };
  return { calls: createSettingsCalls(made), sent };
};

describe('the settings calls', () => {
  it('read the member, the settings and the sign-in methods', async () => {
    const { calls } = client({
      'GET /v1/me': ME,
      'GET /v1/me/settings': SETTINGS,
      'GET /v1/me/sign-in-methods': { methods: [method('password')] },
    });
    await expect(calls.me()).resolves.toMatchObject({ plan: 'gold', is_verified: true });
    await expect(calls.settings()).resolves.toMatchObject(KNOWN);
    await expect(calls.signInMethods()).resolves.toEqual([method('password')]);
  });

  it('send only the changed field, and answer the saved settings', async () => {
    const saved = { ...SETTINGS, show_plan_ring: false };
    const { calls, sent } = client({ 'PUT /v1/me/settings': saved });
    await expect(calls.update({ show_plan_ring: false })).resolves.toMatchObject({
      ...KNOWN,
      show_plan_ring: false,
    });
    expect(sent).toEqual([
      { verb: 'PUT', path: '/v1/me/settings', init: { body: { show_plan_ring: false } } },
    ]);
  });

  it('refuse an answer that is not the contract', async () => {
    const { calls } = client({ 'GET /v1/me/settings': { theme: 'oled' } });
    await expect(calls.settings()).rejects.toMatchObject({ reason: 'bad_response' });
  });

  it('go out on the signed member client', async () => {
    const get = jest.spyOn(api, 'GET').mockResolvedValue({ data: SETTINGS } as never);
    await expect(settingsCalls.settings()).resolves.toMatchObject(KNOWN);
    expect(get).toHaveBeenCalledWith('/v1/me/settings');
  });
});

describe('D17 row rules', () => {
  it('names the linked providers, or none', () => {
    expect(linkedProviders([method('password')])).toBeNull();
    expect(linkedProviders([method('google')])).toBe('google');
    expect(linkedProviders([method('apple')])).toBe('apple');
    expect(linkedProviders([method('apple'), method('google')])).toBe('both');
  });

  it("shows a verified phone's masked digits, or nothing", () => {
    expect(phoneHint([method('password')])).toBeNull();
    expect(phoneHint([method('phone')])).toBeNull();
    expect(phoneHint([method('phone', { phone_hint: '•••• 4521' })])).toBe('•••• 4521');
  });

  it('a row opens only a built screen', () => {
    expect(SETTINGS_LINKS).toEqual({
      security: '/settings/security',
      // H5 (P-0751).
      blocked: '/settings/blocked',
      // P3 (P-0778).
      partnerPreferences: '/upgrade/preferences',
      // Plan & billing (P-0899).
      plan: '/billing',
      privacy: '/settings/privacy',
      // GD3 (P-0915).
      safetyBriefing: '/upgrade/safety-briefing',
      international: '/upgrade/international',
      // D1·F (P-1189).
      filters: '/filters',
    });
    expect(settingsLink('security')).toBe('/settings/security');
    expect(settingsLink('plan')).toBe('/billing');
    expect(settingsLink('verification')).toBeNull();
  });
});
