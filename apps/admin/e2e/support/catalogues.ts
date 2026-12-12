import { permitted, problem, type FakeConsole } from './console-api';

// Made-up A24 catalogue rows for the fake API (MOD-02-ADM-03a, -03b), in the shapes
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

export const languages = () => [
  {
    code: 'en',
    name_key: 'lang.en',
    native_name: 'English',
    aliases: [],
    is_app_locale: true,
    popularity: 100,
    is_active: true,
    etag: TAG,
  },
  {
    code: 'yo',
    name_key: 'lang.yo',
    native_name: 'Yorùbá',
    aliases: ['Yoruba'],
    is_app_locale: false,
    popularity: 80,
    is_active: true,
    etag: TAG,
  },
];

export const reportReasons = () => [
  {
    key: 'harass',
    label_key: 'report.harass',
    severity: 5,
    sla_minutes: 60,
    human_within_1h: true,
    sort: 10,
    is_active: true,
    etag: TAG,
  },
  {
    key: 'spam',
    label_key: 'report.spam',
    severity: 2,
    sla_minutes: 1440,
    human_within_1h: false,
    sort: 20,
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
  languages,
  'report-reasons': reportReasons,
};

/** A report reason's handling: changed only by a request under `abuse_rules.manage`. */
const HANDLING = ['severity', 'sla_minutes', 'human_within_1h'];
export const REASON_REQUEST_ID = '00000000-0000-4000-8000-0000000c0a01';
const accepted = () => ({
  status: 202,
  json: {
    approval_id: REASON_REQUEST_ID,
    status: 'pending',
    expires_at: new Date(Date.now() + 72 * 3_600_000).toISOString(),
  },
});

/** Someone's pending request to change how `spam` is handled. */
export const reasonRequest = () => ({
  id: '00000000-0000-4000-8000-0000000c0a02',
  permission_key: 'abuse_rules.manage',
  action: 'catalogue.report_reason.update',
  target_type: 'report_reason',
  target_id: 'spam',
  payload: { before: { sla_minutes: 1440 }, after: { sla_minutes: 720 } },
  reason: 'Spam waves need a faster look.',
  requested_by: '00000000-0000-4000-8000-00000000ad02',
  requested_at: '2026-11-18T09:00:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  expires_at: new Date(Date.now() + 68 * 3_600_000 + 60_000).toISOString(),
  approver_id: null,
});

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
  String(
    kind === 'languages'
      ? row.code
      : kind === 'effects' || kind === 'report-reasons'
        ? row.key
        : row.id,
  );

export const answerCatalogues = (
  console: FakeConsole,
  options: { changedMeanwhile?: boolean; requests?: Record<string, unknown>[] } = {},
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
      const refused = permitted(
        state,
        kind === 'report-reasons' ? 'abuse_rules.manage' : 'catalogues.manage',
      );
      if (refused) return refused;
      const sent = body as Record<string, unknown>;
      const key = sent.key ?? sent.slug ?? sent.code;
      if (rows().some((row) => (row.key ?? row.slug ?? row.code) === key)) {
        return problem(409, 'duplicate');
      }
      if (kind === 'report-reasons') return accepted();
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
      const fields = Object.keys(body as object).filter((field) => field !== 'reason');
      const handling = fields.filter((field) => HANDLING.includes(field));
      if (kind === 'report-reasons' && handling.length > 0) {
        if (handling.length !== fields.length) return problem(422, 'validation');
        return permitted(state, 'abuse_rules.manage') ?? accepted();
      }
      return { status: 200, json: { ...found, ...(body as object), etag: NEWER } };
    });
  }
  if (options.requests) {
    const requests = options.requests;
    console.answer('GET /admin/v1/approvals', () => ({
      status: 200,
      json: { items: requests, next_cursor: null, prev_cursor: null, has_more: false },
    }));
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
