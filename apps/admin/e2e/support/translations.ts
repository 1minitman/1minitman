import { ADMIN_ID, OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';

// Made-up `i18n_strings` rows for the fake API (MOD-02-ADM-04a), in the shape `GET /admin/v1/i18n`
// serves them: by key, then locale, in cursor pages. Keys and text are invented for the tests.

type Status = 'draft' | 'machine' | 'reviewed' | 'published';
type Locale = 'en' | 'pcm' | 'fr';

type Row = {
  key: string;
  locale: Locale;
  value: string;
  description: string | null;
  is_icu: boolean;
  status: Status;
  max_length: number | null;
  updated_by: string | null;
  updated_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
};

export const stringRow = (
  key: string,
  locale: Locale,
  value: string,
  status: Status,
  extra: Partial<Row> = {},
): Row => ({
  key,
  locale,
  value,
  description: null,
  is_icu: false,
  status,
  max_length: null,
  updated_by: null,
  updated_at: '2026-12-10T12:00:00.000Z',
  reviewed_by: null,
  reviewed_at: null,
  ...extra,
});

/** A key for A25e (MOD-02-ADM-04b): ICU, with a limit and a description, edited by others. */
export const matchRows = () => [
  stringRow(
    'n21.body',
    'en',
    '{count, plural, one {# new spec} other {# new specs}}',
    'published',
    {
      is_icu: true,
      max_length: 120,
      description: 'Body of the new-specs push',
    },
  ),
  stringRow(
    'n21.body',
    'pcm',
    '{count, plural, one {# new spec} other {# new specs}} don land',
    'draft',
    {
      is_icu: true,
      max_length: 120,
      description: 'Body of the new-specs push',
      updated_by: OTHER_ADMIN_ID,
    },
  ),
  stringRow('n21.body', 'fr', 'Nouvelles specs', 'published', {
    is_icu: true,
    max_length: 120,
    description: 'Body of the new-specs push',
    updated_by: ADMIN_ID,
  }),
];

export const translationRows = () => [
  stringRow('n03.title', 'en', 'It’s a match!', 'published'),
  stringRow('n03.title', 'pcm', 'Una don match!', 'reviewed'),
  stringRow('n03.title', 'fr', 'C’est un match !', 'reviewed'),
  stringRow('n07.title', 'en', 'New Direct Spec', 'published'),
  stringRow('n07.title', 'pcm', 'Direct Spec don land', 'draft'),
  stringRow('n20.body', 'en', 'Your account will be deleted in 14 days.', 'published'),
  stringRow('n20.body', 'pcm', 'We go delete your account for 14 days.', 'reviewed'),
  stringRow('n20.body', 'fr', 'Votre compte sera supprimé dans 14 jours.', 'machine'),
  stringRow('admin.nav.flags', 'en', 'Flags', 'draft'),
  // Enough English rows that a locale takes more than one page of 100.
  ...Array.from({ length: 110 }, (_, index) =>
    stringRow(
      `site.filler_${String(index).padStart(3, '0')}`,
      'en',
      `Filler ${index}`,
      'published',
    ),
  ),
];

export interface TranslationsOptions {
  rows?: ReturnType<typeof stringRow>[];
  /** How `POST /i18n/publish` answers for a locale: a status, or 200 with the reviewed count. */
  publish?: Partial<Record<Locale, 503 | 409>>;
  /** A refusal for `PUT /i18n/{key}/{locale}` instead of saving. */
  save?: 'publish_first' | 'invalid_format' | 'not_allowed';
  /**
   * P-1273: per locale, published strings not live yet (an import, or before the first publish).
   * They count in `GET /i18n/pending` and go with the locale's next publish.
   */
  imported?: Partial<Record<Locale, number>>;
  /** P-1273: `GET /i18n/pending` refused (the console falls back to its reviewed rows). */
  pendingFails?: boolean;
}

export const answerTranslations = (console: FakeConsole, options: TranslationsOptions = {}) => {
  let rows: Row[] = options.rows ?? translationRows();
  const imported: Partial<Record<Locale, number>> = { ...options.imported };
  const reviewedIn = (locale: Locale) =>
    rows.filter((row) => row.locale === locale && row.status === 'reviewed').length;
  // P-1273 (TRX-1047): what a publish would change per locale, as the API counts it.
  console.answer('GET /admin/v1/i18n/pending', (_body, state) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    if (options.pendingFails) return problem(503, 'dependency_unavailable');
    const count = (locale: Locale) => reviewedIn(locale) + (imported[locale] ?? 0);
    return { status: 200, json: { en: count('en'), pcm: count('pcm'), fr: count('fr') } };
  });
  console.answer('GET /admin/v1/i18n', (_body, state, _path, query) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const locale = query.get('locale');
    const key = query.get('key');
    const limit = Number(query.get('limit') ?? 50);
    const from = Number(query.get('cursor') ?? 0);
    const matching = rows
      .filter(
        (row) => (locale === null || row.locale === locale) && (key === null || row.key === key),
      )
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.locale < b.locale ? -1 : 1));
    const items = matching.slice(from, from + limit);
    const more = from + limit < matching.length;
    return {
      status: 200,
      json: {
        items,
        next_cursor: more ? String(from + limit) : null,
        prev_cursor: null,
        has_more: more,
      },
    };
  });
  const target = (path: string) => {
    const [, key, locale] = /^\/admin\/v1\/i18n\/([^/]+)\/(en|pcm|fr)/.exec(path) ?? [];
    return { key: key ?? '', locale: (locale ?? 'en') as Locale };
  };
  console.answer('PUT /admin/v1/i18n/{key}/{locale}', (body, state, path) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const { key, locale } = target(path);
    if (options.save === 'publish_first') {
      return problem(409, 'illegal_state', { cause: 'publish_first' });
    }
    if (options.save) {
      return problem(422, 'validation', {
        errors: [{ path: 'value', code: options.save, message: 'refused' }],
      });
    }
    const sent = body as Partial<Row> & { value: string };
    const current = rows.find((row) => row.key === key && row.locale === locale);
    const saved: Row = {
      ...(current ?? stringRow(key, locale, sent.value, 'draft', { is_icu: true })),
      ...(sent.description !== undefined ? { description: sent.description } : {}),
      ...(sent.max_length !== undefined ? { max_length: sent.max_length } : {}),
      ...(sent.is_icu !== undefined ? { is_icu: sent.is_icu } : {}),
      value: sent.value,
      status: 'draft',
      updated_by: ADMIN_ID,
      updated_at: '2026-12-10T21:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null,
    };
    rows = current ? rows.map((row) => (row === current ? saved : row)) : [...rows, saved];
    return { status: 200, json: saved };
  });
  console.answer('POST /admin/v1/i18n/{key}/{locale}/review', (_body, state, path) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const { key, locale } = target(path);
    const current = rows.find((row) => row.key === key && row.locale === locale);
    if (!current) return problem(404, 'not_found');
    if (current.status !== 'draft' && current.status !== 'machine') {
      return problem(409, 'illegal_state', { cause: 'not_reviewable' });
    }
    if (current.updated_by === ADMIN_ID) {
      return problem(409, 'illegal_state', { cause: 'own_edit' });
    }
    const reviewed: Row = {
      ...current,
      status: 'reviewed',
      reviewed_by: ADMIN_ID,
      reviewed_at: '2026-12-10T21:05:00.000Z',
    };
    rows = rows.map((row) => (row === current ? reviewed : row));
    return { status: 200, json: reviewed };
  });
  console.answer('POST /admin/v1/i18n/publish', (body, state) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const locale = (body as { locale: Locale }).locale;
    const answer = options.publish?.[locale];
    if (answer === 503) return problem(503, 'dependency_unavailable');
    const reviewed = rows.filter((row) => row.locale === locale && row.status === 'reviewed');
    const taken = imported[locale] ?? 0;
    if (answer === 409 || reviewed.length + taken === 0) {
      return problem(409, 'illegal_state', { cause: 'nothing_to_publish' });
    }
    imported[locale] = 0;
    rows = rows.map((row) =>
      row.locale === locale && row.status === 'reviewed' ? { ...row, status: 'published' } : row,
    );
    return {
      status: 200,
      json: {
        locale,
        version: 2,
        strings_count: rows.filter((row) => row.locale === locale).length,
        changed: reviewed.length + taken,
        sha256: 'a'.repeat(64),
        published_at: '2026-12-10T20:00:00.000Z',
      },
    };
  });
};
