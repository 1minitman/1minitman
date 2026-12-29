import { ADMIN_ID, problem, type FakeConsole } from './console-api';

// A27's help centre (P-0743) on the fake API: categories with a row hash as their etag; articles,
// one row per locale, through the workflow as MOD-14-API-04 runs it (rule 2): submit, native review
// for pcm and fr, approve (never by the last editor; the safety category under
// content.review_safety), publish (never by the last editor), archive; an edit past draft sends the
// row back to draft. Concrete paths per article, so the shared fake's path table stays as it is.
// P-1201 (TRX-975): each article has an audience; the staff help reads (any signed-in admin) answer
// the live staff articles only, as the API does.

export const OTHER_ADMIN = '00000000-0000-4000-8000-0000000000b2';
export const DRAFT_EN = '0191a2b3-c4d5-7e6f-8a9b-7a0000000001';
export const REVIEW_PCM = '0191a2b3-c4d5-7e6f-8a9b-7a0000000002';
export const MINE_IN_REVIEW = '0191a2b3-c4d5-7e6f-8a9b-7a0000000003';
export const APPROVED_EN = '0191a2b3-c4d5-7e6f-8a9b-7a0000000004';
export const SAFETY_REVIEW = '0191a2b3-c4d5-7e6f-8a9b-7a0000000005';
export const PUBLISHED_EN = '0191a2b3-c4d5-7e6f-8a9b-7a0000000006';
export const NEW_ARTICLE = '0191a2b3-c4d5-7e6f-8a9b-7a0000000007';
export const GONE_ARTICLE = '0191a2b3-c4d5-7e6f-8a9b-7a0000000099';
export const STAFF_LIVE = '0191a2b3-c4d5-7e6f-8a9b-7a0000000008';
export const STAFF_DRAFT = '0191a2b3-c4d5-7e6f-8a9b-7a0000000009';

interface Category {
  id: number;
  key: string;
  title_key: string;
  icon: string;
  deep_link: string | null;
  sort: number;
  is_active: boolean;
  etag: string;
}

type Article = Record<string, unknown> & {
  id: string;
  category_key: string;
  slug: string;
  locale: string;
  title: string;
  audience: string;
  status: string;
  version: number;
  updated_by: string | null;
  native_reviewed_at: string | null;
  live_revision_id: string | null;
};

const now = () => new Date().toISOString();
/** Each fixture a minute older than the one before, so "most recently changed first" is stable. */
let made = 0;
const older = () => new Date(Date.now() - (made += 1) * 60_000).toISOString();
let hash = 1000;
const rehash = () => `h${(hash += 7).toString(16)}`;

const article = (over: Partial<Article> & Pick<Article, 'id' | 'slug' | 'title'>): Article => ({
  category_id: 2,
  category_key: 'billing',
  locale: 'en',
  audience: 'member',
  status: 'draft',
  version: 1,
  is_popular: false,
  view_count: 40,
  helpful_yes: 3,
  helpful_no: 1,
  helpful_no_then_chat: 0,
  live_revision_id: null,
  updated_by: OTHER_ADMIN,
  updated_at: older(),
  summary: null,
  steps: ['Open Settings'],
  body_md: null,
  cta_label_key: null,
  cta_deep_link: null,
  related_ids: [],
  applies_to_plans: [],
  platforms: ['all'],
  last_reviewed_at: null,
  created_by: OTHER_ADMIN,
  submitted_at: null,
  approved_by: null,
  approved_at: null,
  native_reviewed_by: null,
  native_reviewed_at: null,
  published_by: null,
  published_at: null,
  archived_at: null,
  created_at: now(),
  ...over,
});

const SUMMARY_KEYS = [
  'id',
  'category_id',
  'category_key',
  'slug',
  'locale',
  'title',
  'audience',
  'status',
  'version',
  'is_popular',
  'view_count',
  'helpful_yes',
  'helpful_no',
  'helpful_no_then_chat',
  'live_revision_id',
  'updated_by',
  'updated_at',
];

export const answerSupportHelp = (console: FakeConsole) => {
  const categories: Category[] = [
    {
      id: 1,
      key: 'account',
      title_key: 'help.cat.account',
      icon: 'user',
      deep_link: null,
      sort: 10,
      is_active: true,
      etag: rehash(),
    },
    {
      id: 2,
      key: 'billing',
      title_key: 'help.cat.billing',
      icon: 'card',
      deep_link: null,
      sort: 20,
      is_active: true,
      etag: rehash(),
    },
    {
      id: 3,
      key: 'safety',
      title_key: 'help.cat.safety',
      icon: 'shield',
      deep_link: null,
      sort: 30,
      is_active: true,
      etag: rehash(),
    },
  ];
  const articles: Article[] = [
    article({
      id: DRAFT_EN,
      slug: 'refunds',
      title: 'Refunds',
      helpful_yes: 9,
      helpful_no: 3,
      helpful_no_then_chat: 2,
    }),
    article({
      id: REVIEW_PCM,
      slug: 'refunds',
      title: 'Refund dey',
      locale: 'pcm',
      status: 'in_review',
      helpful_yes: 0,
      helpful_no: 0,
    }),
    article({
      id: MINE_IN_REVIEW,
      slug: 'cancel-premium',
      title: 'Cancel Premium',
      status: 'in_review',
      updated_by: ADMIN_ID,
    }),
    article({
      id: APPROVED_EN,
      slug: 'change-plan',
      title: 'Change your plan',
      status: 'approved',
    }),
    article({
      id: SAFETY_REVIEW,
      slug: 'report-someone',
      title: 'Report someone',
      status: 'in_review',
      category_id: 3,
      category_key: 'safety',
    }),
    article({
      id: PUBLISHED_EN,
      slug: 'verify',
      title: 'Get verified',
      status: 'published',
      category_id: 1,
      category_key: 'account',
      live_revision_id: '0191a2b3-c4d5-7e6f-8a9b-7b0000000006',
    }),
    article({
      id: STAFF_LIVE,
      slug: 'refund-runbook',
      title: 'Refund runbook',
      audience: 'staff',
      status: 'published',
      summary: 'How agents refund a payment',
      steps: ['Open the member', 'Choose Refund'],
      body_md: 'Refunds over 50,000 need a second agent.\nWrite the reason in full.',
      last_reviewed_at: '2026-12-20T09:00:00.000Z',
      live_revision_id: '0191a2b3-c4d5-7e6f-8a9b-7b0000000008',
    }),
    article({
      id: STAFF_DRAFT,
      slug: 'chargeback-runbook',
      title: 'Chargeback runbook',
      audience: 'staff',
    }),
  ];
  const find = (path: string) => articles.find((item) => path.includes(item.id));
  const etag = (item: Article) => `"${item.version}"`;
  const summary = (item: Article) =>
    Object.fromEntries(SUMMARY_KEYS.map((key) => [key, item[key]]));
  const touch = (item: Article) => {
    item.version += 1;
    item.updated_at = now();
  };
  const held = (state: { permissions: string[] }, key: string) => state.permissions.includes(key);

  console.answer('GET /admin/v1/help/categories', () => ({
    status: 200,
    json: { items: [...categories].sort((a, b) => a.sort - b.sort) },
  }));
  console.answer('POST /admin/v1/help/categories', (body) => {
    const { reason: _reason, ...fields } = body as Partial<Category> & { reason: string };
    if (categories.some((c) => c.key === fields.key)) return problem(409, 'duplicate');
    const added: Category = {
      id: categories.length + 1,
      key: fields.key!,
      title_key: fields.title_key!,
      icon: fields.icon!,
      deep_link: fields.deep_link ?? null,
      sort: fields.sort ?? 0,
      is_active: fields.is_active ?? true,
      etag: rehash(),
    };
    categories.push(added);
    return { status: 201, json: added, headers: { etag: `"${added.etag}"` } };
  });
  for (const id of [1, 2, 3, 4]) {
    console.answer(`PATCH /admin/v1/help/categories/${id}`, (body, state) => {
      const item = categories.find((c) => c.id === id);
      if (!item) return problem(404, 'not_found');
      if (state.calls.at(-1)?.ifMatch !== `"${item.etag}"`) {
        return problem(412, 'precondition_failed');
      }
      const { reason: _reason, ...fields } = body as Partial<Category> & { reason: string };
      if (fields.key && categories.some((c) => c.id !== id && c.key === fields.key)) {
        return problem(409, 'duplicate');
      }
      Object.assign(item, fields, { etag: rehash() });
      return { status: 200, json: item, headers: { etag: `"${item.etag}"` } };
    });
  }

  console.answer('GET /admin/v1/help/articles', (_body, _state, _path, query) => {
    let items = [...articles];
    const status = query.get('status');
    if (status) items = items.filter((item) => item.status === status);
    const category = query.get('category');
    if (category) items = items.filter((item) => item.category_key === category);
    const locale = query.get('locale');
    if (locale) items = items.filter((item) => item.locale === locale);
    const audience = query.get('audience');
    if (audience) items = items.filter((item) => item.audience === audience);
    items.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return { status: 200, json: { items: items.map(summary), next_cursor: null } };
  });
  console.answer('POST /admin/v1/help/articles', (body) => {
    const { reason: _reason, ...fields } = body as Record<string, unknown> & { reason: string };
    if (articles.some((item) => item.slug === fields.slug && item.locale === fields.locale)) {
      return problem(409, 'duplicate');
    }
    const category = categories.find((c) => c.key === fields.category_key);
    if (!category) {
      return problem(422, 'validation', { errors: [{ path: 'category_key', code: 'invalid' }] });
    }
    const added = article({
      ...(fields as Partial<Article>),
      id: NEW_ARTICLE,
      slug: String(fields.slug),
      title: String(fields.title),
      category_id: category.id,
      updated_by: ADMIN_ID,
      created_by: ADMIN_ID,
      view_count: 0,
      helpful_yes: 0,
      helpful_no: 0,
    });
    articles.push(added);
    return { status: 201, json: added, headers: { etag: etag(added) } };
  });

  const step =
    (action: string) => (_body: unknown, state: { permissions: string[] }, path: string) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      const native = item.locale !== 'en';
      switch (action) {
        case 'submit':
          if (item.status !== 'draft') return problem(409, 'illegal_state');
          item.status = 'in_review';
          item.submitted_at = now();
          break;
        case 'native-review':
          if (!native || !['draft', 'in_review'].includes(item.status)) {
            return problem(409, 'illegal_state');
          }
          item.native_reviewed_at = now();
          item.native_reviewed_by = ADMIN_ID;
          break;
        case 'approve': {
          const needed =
            item.category_key === 'safety' ? 'content.review_safety' : 'content.review';
          if (!held(state, needed) || item.updated_by === ADMIN_ID) {
            return problem(403, 'permission', { permission: needed });
          }
          if (item.status !== 'in_review') return problem(409, 'illegal_state');
          if (native && !item.native_reviewed_at) return problem(409, 'illegal_state');
          item.status = 'approved';
          item.last_reviewed_at = now();
          break;
        }
        case 'publish':
          if (item.updated_by === ADMIN_ID) return problem(403, 'permission');
          if (item.status !== 'approved') return problem(409, 'illegal_state');
          item.status = 'published';
          item.live_revision_id = '0191a2b3-c4d5-7e6f-8a9b-7b00000000ff';
          break;
        case 'archive':
          if (item.status === 'archived') return problem(409, 'illegal_state');
          item.status = 'archived';
          item.live_revision_id = null;
          break;
      }
      touch(item);
      return { status: 200, json: item, headers: { etag: etag(item) } };
    };

  for (const id of [...articles.map((item) => item.id), NEW_ARTICLE, GONE_ARTICLE]) {
    console.answer(`GET /admin/v1/help/articles/${id}`, (_body, _state, path) => {
      const item = find(path);
      return item
        ? { status: 200, json: item, headers: { etag: etag(item) } }
        : problem(404, 'not_found');
    });
    console.answer(`PATCH /admin/v1/help/articles/${id}`, (body, state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.calls.at(-1)?.ifMatch !== etag(item)) return problem(412, 'precondition_failed');
      const { reason: _reason, ...fields } = body as Record<string, unknown> & { reason: string };
      Object.assign(item, fields, {
        status: 'draft',
        updated_by: ADMIN_ID,
        native_reviewed_at: null,
        approved_at: null,
      });
      touch(item);
      return { status: 200, json: item, headers: { etag: etag(item) } };
    });
    for (const action of ['submit', 'native-review', 'approve', 'publish', 'archive']) {
      console.answer(`POST /admin/v1/help/articles/${id}/${action}`, step(action));
    }
  }
  // Staff help: the live staff articles only (published or still serving), never a draft or a
  // member article.
  const staffLive = () =>
    articles.filter(
      (item) =>
        item.audience === 'staff' && item.live_revision_id !== null && item.status !== 'archived',
    );
  const staffSummary = (item: Article) => ({
    id: item.id,
    slug: item.slug,
    locale: item.locale,
    category_key: item.category_key,
    title: item.title,
    summary: item.summary ?? null,
    last_reviewed_at: item.last_reviewed_at ?? null,
  });
  console.answer('GET /admin/v1/help/staff-articles', () => ({
    status: 200,
    json: { items: staffLive().map(staffSummary) },
  }));
  for (const id of [...articles.map((item) => item.id), GONE_ARTICLE]) {
    console.answer(`GET /admin/v1/help/staff-articles/${id}`, (_body, _state, path) => {
      const item = staffLive().find((a) => path.endsWith(a.id));
      return item
        ? {
            status: 200,
            json: { ...staffSummary(item), steps: item.steps, body_md: item.body_md ?? null },
          }
        : problem(404, 'not_found');
    });
  }

  /** Changes an article behind the page's back (another admin), for the 412 case. */
  const changeElsewhere = (id: string) => {
    const item = articles.find((a) => a.id === id);
    if (item) {
      item.title = `${item.title} (edited elsewhere)`;
      item.updated_by = OTHER_ADMIN;
      touch(item);
    }
  };
  return { articles, categories, changeElsewhere };
};
