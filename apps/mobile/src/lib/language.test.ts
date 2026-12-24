import { createMMKV } from 'react-native-mmkv';
import { CONFIG } from './config.test-support';
import {
  chooseLocale,
  deviceRegion,
  LOCALE_KIND,
  offeredLocales,
  registerLocaleSender,
  suggestedLocale,
} from './language';
import { useNetworkStore } from './network';
import { createOutbox } from './outbox';
import { settingsCalls } from './settings';
import { createKv } from './storage/kv';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ regionCode: 'CI' }] }));
jest.mock('./settings', () => ({
  ...jest.requireActual('./settings'),
  settingsCalls: { update: jest.fn(async () => ({})) },
}));

// OB2's language logic (P-0733). The device region is synthetic ('CI').
const LOCALES = [
  { code: 'en' as const, native_name: 'English' },
  { code: 'fr' as const, native_name: 'Français' },
];
const COUNTRIES = [
  {
    iso2: 'NG',
    name_key: 'country.ng',
    dial_code: '+234',
    default_locale: 'en' as const,
    emergency_number: null,
    emergency_number_verified: false,
    allows_international: false,
    is_launch_market: false,
    default_market_status: null,
  },
  {
    iso2: 'CI',
    name_key: 'country.ci',
    dial_code: '+225',
    default_locale: 'fr' as const,
    emergency_number: null,
    emergency_number_verified: false,
    allows_international: false,
    is_launch_market: false,
    default_market_status: null,
  },
];
const box = () => {
  const made = createOutbox({ storage: createKv(createMMKV({ id: `lang-${Math.random()}` })) });
  made.setMember('0190f0f0-0000-7000-8000-0000000000m1');
  return made;
};

beforeEach(() => {
  jest.clearAllMocks();
  usePreferencesStore.getState().reset();
  useSessionStore.getState().clear();
  useNetworkStore.setState({ online: false });
});

describe('the suggestion (P-0733)', () => {
  test("the device region's country default, only when that language is offered", () => {
    const config = CONFIG({ locales: LOCALES, countries: COUNTRIES });
    expect(deviceRegion()).toBe('CI');
    expect(suggestedLocale(config, 'CI')).toBe('fr');
    expect(suggestedLocale(config, 'ng')).toBe('en');
    expect(
      suggestedLocale(CONFIG({ locales: [LOCALES[0]!], countries: COUNTRIES }), 'CI'),
    ).toBeNull();
    expect(suggestedLocale(config, 'KE')).toBeNull();
    expect(suggestedLocale(config, null)).toBeNull();
    expect(suggestedLocale(null, 'CI')).toBeNull();
  });

  test('the list is config’s, or English before any config', () => {
    expect(offeredLocales(CONFIG({ locales: LOCALES }))).toEqual(LOCALES);
    expect(offeredLocales(null)).toEqual([{ code: 'en', native_name: 'English' }]);
  });
});

describe('choosing (P-0733)', () => {
  test('signed out: applied on the device only, nothing queued', () => {
    const outbox = box();
    expect(chooseLocale('fr', outbox)).toBe(true);
    expect(usePreferencesStore.getState().locale).toBe('fr');
    expect(outbox.pending()).toEqual([]);
    expect(chooseLocale('fr', outbox)).toBe(false);
    expect(chooseLocale('xx', outbox)).toBe(false);
  });

  test('signed in: queued for users.locale, and no request carries the device region', async () => {
    useSessionStore.setState({
      member: { id: 'm', status: 'active', onboarding_step: 10 } as never,
    });
    const outbox = box();
    registerLocaleSender(outbox);
    chooseLocale('fr', outbox);
    const queued = outbox.pending().filter((item) => item.kind === LOCALE_KIND);
    expect(queued.map((item) => item.payload)).toEqual([{ locale: 'fr' }]);
    await outbox.flush();
    expect(settingsCalls.update).toHaveBeenCalledWith({ locale: 'fr' });
    expect(JSON.stringify(jest.mocked(settingsCalls.update).mock.calls)).not.toContain('CI');
  });
});
