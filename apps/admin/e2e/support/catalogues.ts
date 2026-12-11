import { permitted, problem, type FakeConsole } from './console-api';

// Made-up A24 catalogue rows for the fake API (MOD-02-ADM-03a), in the shapes
// `/admin/v1/catalogues/*` serves: each row with its content `etag`, a change refused (412) when
// `If-Match` names an older one. Keys, labels and counts are invented for the tests.

const TAG = '0123456789abcdef';
const NEWER = 'fedcba9876543210';
const quoted = (tag: string) => `"${tag}"`;

export const prompts = () => [
  {
    id: 1,
    key: 'perfect_sunday',
    text_key: 'prompt.perfect_sunday',
    allows_text: true,
    allows_voice: true,
    sort: 10,
    is_active: true,
    etag: TAG,
  },
  {
    id: 2,
    key: 'green_flag',
    text_key: 'prompt.green_flag',
    allows_text: true,
    allows_voice: false,
    sort: 20,
    is_active: true,
    etag: TAG,
  },
  {
    id: 3,
    key: 'test_unlabelled',
    text_key: 'prompt.test_unlabelled',
    allows_text: true,
    allows_voice: true,
    sort: 30,
    is_active: false,
    etag: TAG,
  },
];

export const vibes = () => [
  {
    id: 4,
    slug: 'afrobeats',
    category: 'music',
    label_key: 'vibe.afrobeats',
    aliases: ['afro'],
    popularity: 100,
    is_active: true,
    etag: TAG,
  },
];

export const effects = () => [
  {
    key: 'confetti',
    label_key: 'fx.confetti',
    animation_ref: 'fx/confetti.lottie',
    min_role: 'CLASSIC',
    plays_once: true,
    is_active: true,
    etag: TAG,
  },
  {
    key: 'spotlight',
    label_key: 'fx.spotlight',
    animation_ref: 'fx/spotlight.lottie',
    min_role: 'SUPER',
    plays_once: true,
    is_active: true,
    etag: TAG,
  },
];

export const optionSets = () => [
  {
    key: 'drink',
    label_key: 'opt.drink',
    question_key: null,
    multi_select: false,
    max_select: null,
    in_profile: true,
    in_preferences: true,
    premium_only: false,
    sort: 2,
  },
  {
    key: 'diet',
    label_key: 'opt.diet',
    question_key: null,
    multi_select: false,
    max_select: null,
    in_profile: true,
    in_preferences: false,
    premium_only: false,
    sort: 1,
  },
];

export const options = () => [
  {
    id: 7,
    set_key: 'drink',
    key: 'social_weekends',
    label_key: 'opt.drink.social_weekends',
    sort: 20,
    is_prefer_not_to_say: false,
    is_active: true,
    etag: TAG,
  },
  {
    id: 8,
    set_key: 'diet',
    key: 'halal',
    label_key: 'opt.diet.halal',
    sort: 30,
    is_prefer_not_to_say: false,
    is_active: true,
    etag: TAG,
  },
];

export const industries = () => [
  {
    id: 9,
    slug: 'creative',
    label_key: 'ind.creative',
    aliases: ['media'],
    is_active: true,
    etag: TAG,
  },
];

const ROWS: Record<string, () => Record<string, unknown>[]> = {
  prompts,
  vibes,
  effects,
  options,
  industries,
};

const LABELS = [
  {
    key: 'prompt.perfect_sunday',
    locale: 'en',
    value: 'My perfect Sunday (API)',
    status: 'published',
  },
  { key: 'prompt.perfect_sunday', locale: 'pcm', value: 'My best Sunday na…', status: 'reviewed' },
  { key: 'prompt.perfect_sunday', locale: 'fr', value: 'Mon dimanche parfait…', status: 'draft' },
];

const i18nRow = (row: (typeof LABELS)[number]) => ({
  ...row,
  description: null,
  is_icu: false,
  max_length: null,
  updated_by: null,
  updated_at: '2026-11-18T15:00:00.000Z',
  reviewed_by: null,
  reviewed_at: null,
});

const idOf = (kind: string, row: Record<string, unknown>) =>
  String(kind === 'effects' ? row.key : row.id);

export const answerCatalogues = (
  console: FakeConsole,
  options: { changedMeanwhile?: boolean } = {},
) => {
  // The row as served now: after a change elsewhere it carries a newer content tag.
  let changed = options.changedMeanwhile ?? false;
  const tagNow = () => (changed ? NEWER : TAG);
  for (const kind of Object.keys(ROWS)) {
    const rows = (): Record<string, unknown>[] =>
      (ROWS[kind] ?? (() => []))().map((row) => ({ ...row, etag: tagNow() }));
    console.answer(`GET /admin/v1/catalogues/${kind}`, (_body, state) => {
      const refused = permitted(state, 'catalogues.manage');
      return refused ?? { status: 200, json: { items: rows() } };
    });
    console.answer(`GET /admin/v1/catalogues/${kind}/{id}`, (_body, state, path) => {
      const refused = permitted(state, 'catalogues.manage');
      if (refused) return refused;
      const found = rows().find((row) => path.endsWith(`/${idOf(kind, row)}`));
      return found
        ? { status: 200, json: found, headers: { etag: quoted(String(found.etag)) } }
        : problem(404, 'not_found');
    });
    console.answer(`POST /admin/v1/catalogues/${kind}`, (body, state) => {
      const refused = permitted(state, 'catalogues.manage');
      if (refused) return refused;
      const sent = body as Record<string, unknown>;
      const key = sent.key ?? sent.slug;
      if (rows().some((row) => (row.key ?? row.slug) === key)) return problem(409, 'duplicate');
      return { status: 201, json: { ...sent, id: 99, is_active: true, etag: TAG } };
    });
    console.answer(`PATCH /admin/v1/catalogues/${kind}/{id}`, (body, state, path) => {
      const refused = permitted(state, 'catalogues.manage');
      if (refused) return refused;
      const found = rows().find((row) => path.endsWith(`/${idOf(kind, row)}`));
      if (!found) return problem(404, 'not_found');
      const sent = state.calls.at(-1)?.ifMatch;
      if (!sent) return problem(428, 'precondition_required');
      if (sent !== quoted(String(found.etag))) return problem(412, 'precondition_failed');
      return { status: 200, json: { ...found, ...(body as object), etag: NEWER } };
    });
  }
  console.answer('GET /admin/v1/catalogues/option-sets', (_body, state) => {
    const refused = permitted(state, 'catalogues.manage');
    return refused ?? { status: 200, json: { items: optionSets() } };
  });
  console.answer('GET /admin/v1/i18n', (_body, state, _path, query) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const prefix = query.get('key_prefix');
    const key = query.get('key');
    const locale = query.get('locale');
    const items = LABELS.filter(
      (row) =>
        (prefix === null || row.key.startsWith(prefix)) &&
        (key === null || row.key === key) &&
        (locale === null || row.locale === locale),
    ).map(i18nRow);
    return {
      status: 200,
      json: { items, next_cursor: null, prev_cursor: null, has_more: false },
    };
  });
  return {
    /** Another admin changes every row now; the page still holds the older tag. */
    changeElsewhere: () => {
      changed = true;
    },
  };
};
