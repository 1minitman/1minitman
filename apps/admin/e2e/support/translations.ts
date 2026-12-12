import { permitted, problem, type FakeConsole } from './console-api';

// Made-up `i18n_strings` rows for the fake API (MOD-02-ADM-04a), in the shape `GET /admin/v1/i18n`
// serves them: by key, then locale, in cursor pages. Keys and text are invented for the tests.

type Status = 'draft' | 'machine' | 'reviewed' | 'published';
type Locale = 'en' | 'pcm' | 'fr';

export const stringRow = (key: string, locale: Locale, value: string, status: Status) => ({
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
});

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
}

export const answerTranslations = (console: FakeConsole, options: TranslationsOptions = {}) => {
  let rows = options.rows ?? translationRows();
  console.answer('GET /admin/v1/i18n', (_body, state, _path, query) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const locale = query.get('locale');
    const limit = Number(query.get('limit') ?? 50);
    const from = Number(query.get('cursor') ?? 0);
    const matching = rows
      .filter((row) => locale === null || row.locale === locale)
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
  console.answer('POST /admin/v1/i18n/publish', (body, state) => {
    const refused = permitted(state, 'i18n.manage');
    if (refused) return refused;
    const locale = (body as { locale: Locale }).locale;
    const answer = options.publish?.[locale];
    if (answer === 503) return problem(503, 'dependency_unavailable');
    const reviewed = rows.filter((row) => row.locale === locale && row.status === 'reviewed');
    if (answer === 409 || reviewed.length === 0) {
      return problem(409, 'illegal_state', { cause: 'nothing_to_publish' });
    }
    rows = rows.map((row) =>
      row.locale === locale && row.status === 'reviewed' ? { ...row, status: 'published' } : row,
    );
    return {
      status: 200,
      json: {
        locale,
        version: 2,
        strings_count: rows.filter((row) => row.locale === locale).length,
        changed: reviewed.length,
        sha256: 'a'.repeat(64),
        published_at: '2026-12-10T20:00:00.000Z',
      },
    };
  });
};
