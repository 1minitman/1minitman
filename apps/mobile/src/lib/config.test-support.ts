import type { ConfigBootstrap } from '@1minitman/contracts';

/** A whole `GET /v1/config` answer for tests (P-0714); synthetic values only. */
export const CONFIG = (over: Partial<ConfigBootstrap> = {}): ConfigBootstrap => ({
  update: {
    state: 'none',
    min_supported: '0.1.0',
    latest: '0.1.0',
    store_url: null,
    download_mb: null,
    min_os_version: null,
    release_notes_key: null,
    runtime_version: null,
  },
  maintenance: null,
  config: { 'auth.password_min_length': 12 },
  flags: { 'groups.enabled': false, 'something.else': true },
  locales: [{ code: 'en', native_name: 'English' }],
  countries: [],
  i18n: { en: 3, pcm: 0, fr: 0 },
  contacts: { help: 'help@example.test' },
  oauth: { google_web_client_id: null, apple_services_id: null },
  sign_in: { phone: false },
  ...over,
});
