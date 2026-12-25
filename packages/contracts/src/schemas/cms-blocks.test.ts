import { describe, expect, test } from 'bun:test';
import {
  isHttpsUrl,
  isInternalPath,
  LinkTargetSchema,
  CMS_BLOCK_SCHEMAS,
  CMS_LEGACY_BLOCK_KINDS,
  CMS_UNDEFINED_BLOCK_KINDS,
  CMS_WRITABLE_BLOCK_KINDS,
  checkBlockContent,
  cmsBlockJsonSchemas,
  type CmsBlockKind,
} from './cms-blocks';
import {
  CMS_SETTINGS_SCHEMAS,
  CMS_UNDEFINED_SETTINGS_KEYS,
  checkSettingsValue,
  cmsSettingsJsonSchemas,
  type CmsSettingsKey,
} from './cms-settings';

// MOD-15-API-01 (P-0570): every writable block kind has a schema and a valid fixture; the limits
// of [WEB §6.3] and its modules refuse what is too long or out of shape; kinds and settings keys
// with no source (GAP-MOD15-20) and the legacy kinds are refused on write, never passed through.

const media = '0190a000-0000-7000-8000-000000000001';
const ref = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** One valid fixture per writable kind. */
export const BLOCK_FIXTURES: Record<CmsBlockKind, unknown> = {
  hero_promise: {
    eyebrow: 'Lagos',
    headline: 'Synthetic headline',
    subhead: 'Synthetic subhead text.',
    cta: { mobile: 'button', desktop: 'qr' },
    secondary_link: { label: 'How it works', target: '/how-it-works' },
    visual_mode: 'illustration',
    illustration: media,
  },
  proof_trio: {
    items: [
      { key: 'real', icon: 'verified', title: 'Real', body: 'Synthetic body.' },
      { key: 'intentional', icon: 'specs', title: 'Intentional', body: 'Synthetic body.' },
      { key: 'time', icon: 'ring', title: 'Time', body: 'Synthetic body.' },
    ],
  },
  intro_ring_explainer: {
    title: 'Synthetic ring title',
    steps: [
      { title: 'Get verified', body: 'Synthetic body.' },
      { title: 'Like or pass', body: 'Synthetic body.' },
      { title: 'Start your minute', body: 'Synthetic body.' },
    ],
    demo_enabled: true,
    demo_caption: 'Synthetic caption.',
  },
  feature_list: {
    variant: 'safety',
    title: 'Safety',
    intro: 'Synthetic intro.',
    items: [{ icon: 'verified', title: 'Synthetic item', body: 'Synthetic body.' }],
    cta: { label: 'Synthetic label', target: '/safety' },
  },
  promise_band: {
    line: 'Synthetic band line',
    support: 'Synthetic support',
    link: { label: 'Synthetic label', target: '/safety' },
  },
  plans_teaser: {
    title: 'Plans',
    intro: 'Synthetic intro.',
    highlight_plan: 'premium',
    cta: { label: 'Synthetic label', target: '/plans' },
  },
  plan_cards: { intro: 'Synthetic intro.' },
  plan_compare_table: {},
  billing_facts: { intro: 'Synthetic intro.' },
  black_badge_explainer: { intro: 'Synthetic intro.' },
  stories_teaser: {
    title: 'Stories',
    story_refs: [ref(2)],
    cta: { label: 'Synthetic label', target: '/stories' },
  },
  city_strip: { title: 'Synthetic title', cta_waitlist: { label: 'Synthetic label' } },
  press_logos: { title: 'Synthetic title' },
  faq_list: { title: 'Questions', topic: 'home', show_more_link: '/help' },
  cta_band: { title: 'Synthetic title', body: 'Synthetic body.', device_mockup: media },
  download_panel: { title: 'Download', mockup: media },
  interest_tiles: {
    title: 'Synthetic title',
    tiles: [1, 2, 3, 4, 5, 6].map((n) => ({ label: `Tile ${n}`, photo: ref(n) })),
  },
  circle_invite: {
    title: '1minit Circle',
    body: 'Synthetic body.',
    cta: { label: 'Join', target: '/newsletter' },
  },
  page_header: { title: 'How it works', intro: 'Synthetic intro.' },
  rich_text: { body: '## Synthetic heading\n\nSynthetic paragraph.', width: 'narrow' },
  media_feature: { media, title: 'Synthetic title', body: 'Synthetic body.', layout: 'right' },
  steps_timeline: { items: [{ number: 1, title: 'Download', body: 'Synthetic body.' }] },
  timeline: { items: [{ date: '2026-11-18', title: 'Founded', body: 'Synthetic body.' }] },
  glossary: { terms: [{ term: 'Spec', definition: 'Synthetic definition.' }] },
  values_list: { items: [{ title: 'Real', body: 'Synthetic body.' }] },
  team_grid: { people: [{ name: 'Synthetic Person', role: 'Founder' }] },
  emergency_numbers: { countries: ['NG'] },
  tips_list: { title: 'Synthetic title', items: ['Synthetic tip.'] },
  cta_pair: {
    primary: { label: 'Report a safety issue', target: '/report' },
    secondary: { label: 'Community Guidelines', target: '/guidelines' },
  },
  help_links: { category_key: 'safety' },
  offer_claim: { offer_id: ref(3) },
  waitlist_form: { default_market: 1 },
  newsletter_signup: {
    title: 'Synthetic title',
    topics: [{ key: 'city_launches', label: 'City launches' }],
    default_topics: ['city_launches'],
  },
  form_embed: { form_key: 'contact' },
  job_list: { filters_enabled: true },
  media_kit: { assets: [media] },
  legal_document_view: { document_id: ref(4) },
};

describe('MOD-15 block schemas', () => {
  test('every writable kind has a schema and a fixture that passes it', () => {
    expect(Object.keys(BLOCK_FIXTURES).sort()).toEqual([...CMS_WRITABLE_BLOCK_KINDS].sort());
    for (const kind of CMS_WRITABLE_BLOCK_KINDS) {
      const result = checkBlockContent(kind, BLOCK_FIXTURES[kind]);
      expect({ kind, ok: result.ok }).toEqual({ kind, ok: true });
    }
  });

  test('the writable, undefined and legacy kinds do not overlap', () => {
    const all = [
      ...CMS_WRITABLE_BLOCK_KINDS,
      ...CMS_UNDEFINED_BLOCK_KINDS,
      ...CMS_LEGACY_BLOCK_KINDS,
    ];
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(54);
  });

  test('undefined, legacy and unknown kinds are refused, whatever the content', () => {
    for (const kind of CMS_UNDEFINED_BLOCK_KINDS) {
      expect(checkBlockContent(kind, {})).toEqual({ ok: false, reason: 'kind_not_defined' });
    }
    for (const kind of CMS_LEGACY_BLOCK_KINDS) {
      expect(checkBlockContent(kind, {})).toEqual({ ok: false, reason: 'kind_read_only' });
    }
    expect(checkBlockContent('support_resources', {})).toEqual({
      ok: false,
      reason: 'unknown_kind',
    });
    expect(checkBlockContent('__proto__', {})).toEqual({ ok: false, reason: 'unknown_kind' });
  });

  test('limits and shapes refuse what [WEB §6.3] does not allow', () => {
    const bad: [CmsBlockKind, unknown][] = [
      // headline over 40, subhead missing
      ['hero_promise', { ...(BLOCK_FIXTURES.hero_promise as object), headline: 'x'.repeat(41) }],
      ['hero_promise', { ...(BLOCK_FIXTURES.hero_promise as object), subhead: undefined }],
      // member cards without the member_cards mode, and an under-18 card
      [
        'hero_promise',
        {
          ...(BLOCK_FIXTURES.hero_promise as object),
          visual_mode: 'member_cards',
          member_cards: [1, 2, 3].map((n) => ({
            photo: ref(n),
            first_name: 'Ada',
            age: 17,
            city: 'Lagos',
            verified: true,
          })),
        },
      ],
      ['hero_promise', { ...(BLOCK_FIXTURES.hero_promise as object), visual_mode: 'member_cards' }],
      // proofs out of order, two items
      [
        'proof_trio',
        { items: [...(BLOCK_FIXTURES.proof_trio as { items: unknown[] }).items].reverse() },
      ],
      [
        'proof_trio',
        { items: (BLOCK_FIXTURES.proof_trio as { items: unknown[] }).items.slice(0, 2) },
      ],
      // an unknown field (strict), an http link, a raw script target
      ['page_header', { title: 'Hi', extra: 1 }],
      [
        'cta_pair',
        {
          primary: { label: 'A', target: 'http://x.test' },
          secondary: { label: 'B', target: '/b' },
        },
      ],
      [
        'cta_pair',
        {
          primary: { label: 'A', target: 'javascript:alert(1)' },
          secondary: { label: 'B', target: '/b' },
        },
      ],
      // faq refs and topic together; five tiles; a wrong width; a lower-case country
      ['faq_list', { title: 'Q', topic: 'home', faq_refs: [ref(1), ref(2), ref(3)] }],
      [
        'interest_tiles',
        { title: 'T', tiles: [1, 2, 3, 4, 5].map((n) => ({ label: 'L', photo: ref(n) })) },
      ],
      ['rich_text', { body: 'Text', width: 'full' }],
      ['emergency_numbers', { countries: ['ng'] }],
      // a default newsletter topic that is not offered; a form key not in the list
      [
        'newsletter_signup',
        { title: 'N', topics: [{ key: 'circle', label: 'C' }], default_topics: ['safety_tips'] },
      ],
      ['form_embed', { form_key: 'payments' }],
      // an empty required text
      ['tips_list', { title: '   ', items: ['x'] }],
    ];
    for (const [kind, content] of bad) {
      const result = checkBlockContent(kind, content);
      expect({ kind, content, ok: result.ok }).toEqual({ kind, content, ok: false });
    }
  });

  test('text limits count code points, after trimming', () => {
    const emoji = '😀'.repeat(40);
    expect(
      checkBlockContent('hero_promise', {
        ...(BLOCK_FIXTURES.hero_promise as object),
        headline: emoji,
      }).ok,
    ).toBe(true);
    expect(
      checkBlockContent('hero_promise', {
        ...(BLOCK_FIXTURES.hero_promise as object),
        headline: `  ${'x'.repeat(40)}  `,
      }).ok,
    ).toBe(true);
  });

  test('rule 23: the plans blocks never accept a typed price; prices come from GET /public/v1/plans', () => {
    const PLAN_BLOCKS = [
      'plans_teaser',
      'plan_cards',
      'plan_compare_table',
      'billing_facts',
      'black_badge_explainer',
    ] as const;
    for (const kind of PLAN_BLOCKS) {
      const schema = CMS_BLOCK_SCHEMAS[kind];
      for (const field of [
        'price',
        'amount',
        'currency',
        'prices',
        'price_text',
        'monthly_price',
      ]) {
        expect({
          kind,
          field,
          accepted: schema.safeParse({ ...(BLOCK_FIXTURES[kind] as object), [field]: '₦5,000' })
            .success,
        }).toEqual({ kind, field, accepted: false });
      }
    }
  });

  test('every block schema exports as JSON Schema', () => {
    const schemas = cmsBlockJsonSchemas() as Record<string, { type?: string }>;
    expect(Object.keys(schemas).sort()).toEqual([...CMS_WRITABLE_BLOCK_KINDS].sort());
    for (const kind of CMS_WRITABLE_BLOCK_KINDS) {
      expect({ kind, type: schemas[kind]!.type }).toEqual({ kind, type: 'object' });
    }
    expect(Object.keys(CMS_BLOCK_SCHEMAS)).toHaveLength(37);
  });
});

/** The values migration 0001 seeds [SQL], but `navigation` (an empty placeholder). */
const SEEDED: Partial<Record<CmsSettingsKey, unknown>> = {
  socials: [],
  app: {
    ios: { status: 'live', app_store_id: null, url: null, provider_token: null },
    android: { status: 'live', package_name: null, url: null },
    countries_available: ['NG'],
    min_os: { ios: '15', android: '9' },
    cta_label: { en: 'Get the app' },
    badge_assets: {},
    qr_target: null,
  },
  banner: { enabled: false },
  maintenance: {
    enabled: false,
    message: null,
    until: null,
    status_url: null,
    exempt_forms: ['safety_report'],
  },
  offline_message: { en: 'You are offline. Check your connection and try again.' },
  consent: {
    policy_version: null,
    cookie_lifetime_days: 180,
    categories: [
      {
        key: 'necessary',
        locked: true,
        storage: [
          { name: 'mm_consent', lifetime: '6 months' },
          { name: 'mm_locale', lifetime: '12 months' },
          { name: 'mm-theme', type: 'local_storage' },
        ],
      },
      {
        key: 'analytics',
        locked: false,
        vendors: [{ name: 'PostHog Cloud', retention: '1 year' }],
      },
      { key: 'marketing', locked: false, vendors: [] },
    ],
  },
  locales: ['en', 'pcm', 'fr'],
  company_facts: [],
  support_reply_times: { en: 'We reply in about 2 hours' },
  emergency_numbers: [{ country: 'NG', number: '112', verified_by: null, verified_at: null }],
  feature_flags: {
    calls_announced: false,
    interest_tiles: false,
    circle: false,
    stories: false,
    press: false,
    offer: false,
  },
  analytics: { vendor: 'posthog', site_id: null },
  contacts: {
    help: 'help@1minitman.com',
    press: 'press@1minitman.com',
    careers: 'careers@1minitman.com',
    investors: 'investors@1minitman.com',
    privacy: 'privacy@1minitman.com',
    security: 'security@1minitman.com',
  },
};

describe('MOD-15 settings schemas', () => {
  test('every seeded value passes its schema, navigation aside (a placeholder to replace)', () => {
    const keys = Object.keys(CMS_SETTINGS_SCHEMAS).filter((key) => key !== 'navigation');
    expect(Object.keys(SEEDED).sort()).toEqual(keys.sort());
    for (const [key, value] of Object.entries(SEEDED)) {
      const result = checkSettingsValue(key, value);
      expect({ key, ok: result.ok }).toEqual({ key, ok: true });
    }
    expect(checkSettingsValue('navigation', { header: [], footer: [] }).ok).toBe(false);
  });

  test('a navigation, an enabled banner and localised text follow their sources', () => {
    expect(
      checkSettingsValue('navigation', {
        header: {
          items: [{ label: { en: 'Safety' }, target: '/safety' }],
          cta_label: { en: 'Synthetic label' },
        },
        footer: {
          groups: [
            { title: { en: 'Product' }, links: [{ label: { en: 'Plans' }, target: '/plans' }] },
          ],
          legal_line: { en: 'Synthetic legal line' },
        },
      }).ok,
    ).toBe(true);
    // A header item over 20 characters; an enabled banner with no message; an incident that can be
    // dismissed; text with no English; a locale the site does not have.
    expect(
      checkSettingsValue('navigation', {
        header: {
          items: [{ label: { en: 'x'.repeat(21) }, target: '/a' }],
          cta_label: { en: 'Go' },
        },
        footer: {
          groups: [{ title: { en: 'P' }, links: [{ label: { en: 'A' }, target: '/a' }] }],
          legal_line: { en: 'L' },
        },
      }).ok,
    ).toBe(false);
    expect(checkSettingsValue('banner', { enabled: true, id: 'b1', kind: 'info' }).ok).toBe(false);
    expect(
      checkSettingsValue('banner', {
        enabled: true,
        id: 'b1',
        kind: 'incident',
        message: { en: 'Down' },
        dismissible: true,
      }).ok,
    ).toBe(false);
    expect(checkSettingsValue('offline_message', { fr: 'Hors ligne' }).ok).toBe(false);
    // A social link must be https.
    expect(
      checkSettingsValue('socials', [
        {
          network: 'instagram',
          url: 'https://instagram.com/synthetic',
          label: { en: 'Instagram' },
        },
      ]).ok,
    ).toBe(true);
    expect(checkSettingsValue('socials', [{ network: 'instagram', url: 'http://x.test' }]).ok).toBe(
      false,
    );
    expect(checkSettingsValue('offline_message', { en: 'Offline', de: 'Offline' }).ok).toBe(false);
  });

  test('keys with no source and unknown keys are refused', () => {
    for (const key of CMS_UNDEFINED_SETTINGS_KEYS) {
      expect(checkSettingsValue(key, [])).toEqual({ ok: false, reason: 'key_not_defined' });
    }
    expect(checkSettingsValue('theme', {})).toEqual({ ok: false, reason: 'unknown_key' });
    expect(Object.keys(CMS_SETTINGS_SCHEMAS).length + CMS_UNDEFINED_SETTINGS_KEYS.length).toBe(16);
  });

  test('every settings schema exports as JSON Schema', () => {
    const schemas = cmsSettingsJsonSchemas() as Record<string, unknown>;
    expect(Object.keys(schemas).sort()).toEqual(Object.keys(CMS_SETTINGS_SCHEMAS).sort());
  });
});

describe('link targets ([WEB §6.4] rule 2)', () => {
  test('internal paths and https URLs to a host pass', () => {
    for (const value of [
      '/',
      '/safety',
      '/help/getting-started?x=1#top',
      'https://example.com/a?b=c',
    ]) {
      expect({ value, ok: LinkTargetSchema.safeParse(value).success }).toEqual({ value, ok: true });
    }
  });

  test('other hosts in disguise, credentials, other schemes and unsafe characters are refused', () => {
    for (const value of [
      '//evil.example',
      '/\\evil.example',
      '/a\\b',
      'https://',
      'https:///path',
      'https://u:p@x.test',
      'https://user@x.test',
      'https://:p@x.test',
      'http://x.test',
      'javascript:alert(1)',
      'data:text/html,x',
      'HTTPS:x',
      '/a b',
      ' /a',
      '/a\nb',
      'https://x.test/\tpath',
      '/a\u0085b',
      '/a\u2028b',
      'evil.example',
    ]) {
      expect({ value, ok: LinkTargetSchema.safeParse(value).success }).toEqual({
        value,
        ok: false,
      });
    }
    expect(isInternalPath('https://x.test')).toBe(false);
    expect(isHttpsUrl('/safety')).toBe(false);
  });

  test('settings URLs are https URLs to a host, never paths', () => {
    expect(checkSettingsValue('socials', [{ network: 'x', url: '//evil.example' }]).ok).toBe(false);
    expect(checkSettingsValue('socials', [{ network: 'x', url: 'https://u:p@x.test' }]).ok).toBe(
      false,
    );
    expect(checkSettingsValue('socials', [{ network: 'x', url: '/x' }]).ok).toBe(false);
  });
});
