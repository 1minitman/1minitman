import { describe, expect, test } from 'vitest';
import {
  articleActions,
  articleCreate,
  articleErrors,
  articleEtag,
  articleForm,
  articlePatch,
  categoryCreate,
  categoryErrors,
  categoryEtag,
  categoryForm,
  categoryPatch,
  emptyArticleForm,
  emptyCategoryForm,
  helpSearch,
  helpfulPercent,
  relatedOf,
  stepsOf,
  type HelpArticle,
  type HelpCategory,
} from './help';

const ME = '0193f1a2-0000-7000-8000-0000000000a1';
const OTHER = '0193f1a2-0000-7000-8000-0000000000a2';
const RELATED = '0193f1a2-0000-7000-8000-0000000000c1';

const CATEGORY: HelpCategory = {
  id: 3,
  key: 'billing',
  title_key: 'help.cat.billing',
  icon: 'card',
  deep_link: null,
  sort: 30,
  is_active: true,
  etag: '9f2c',
};

const ARTICLE: HelpArticle = {
  id: '0193f1a2-0000-7000-8000-0000000000b1',
  category_id: 3,
  category_key: 'billing',
  slug: 'refunds',
  locale: 'en',
  title: 'Refunds',
  audience: 'member',
  status: 'draft',
  version: 4,
  is_popular: false,
  view_count: 120,
  helpful_yes: 9,
  helpful_no: 3,
  helpful_no_then_chat: 2,
  live_revision_id: null,
  updated_by: OTHER,
  updated_at: '2026-12-20T09:00:00.000Z',
  summary: 'How refunds work',
  steps: ['Open Settings', 'Tap Billing'],
  body_md: null,
  cta_label_key: null,
  cta_deep_link: null,
  related_ids: [],
  applies_to_plans: ['premium'],
  platforms: ['all'],
  last_reviewed_at: null,
  created_by: OTHER,
  submitted_at: null,
  approved_by: null,
  approved_at: null,
  native_reviewed_by: null,
  native_reviewed_at: null,
  published_by: null,
  published_at: null,
  archived_at: null,
  created_at: '2026-12-01T09:00:00.000Z',
};

describe('the list (P-0743)', () => {
  test('the URL keeps valid filters only', () => {
    expect(helpSearch({ status: 'in_review', category: 'billing', locale: 'pcm' })).toEqual({
      status: 'in_review',
      category: 'billing',
      locale: 'pcm',
    });
    expect(helpSearch({ status: 'live', category: 'Bad Key', locale: 'de' })).toEqual({});
    // P-1201: the audience filter, member or staff only.
    expect(helpSearch({ audience: 'staff' })).toEqual({ audience: 'staff' });
    expect(helpSearch({ audience: 'everyone' })).toEqual({});
  });

  test('helpful %: rounded; none before any answer', () => {
    expect(helpfulPercent(9, 3)).toBe(75);
    expect(helpfulPercent(2, 1)).toBe(67);
    expect(helpfulPercent(0, 0)).toBeNull();
  });

  test('ETags are the tokens, quoted', () => {
    expect(articleEtag(ARTICLE)).toBe('"4"');
    expect(categoryEtag(CATEGORY)).toBe('"9f2c"');
  });
});

describe('categories', () => {
  test('errors: key, i18n title key, icon, sort in range, a reason', () => {
    expect(categoryErrors(emptyCategoryForm())).toEqual(['key', 'titleKey', 'icon', 'reason']);
    const ok = { ...categoryForm(CATEGORY), reason: 'Reordering' };
    expect(categoryErrors(ok)).toEqual([]);
    expect(categoryErrors({ ...ok, key: 'Billing' })).toEqual(['key']);
    expect(categoryErrors({ ...ok, titleKey: 'billing' })).toEqual(['titleKey']);
    expect(categoryErrors({ ...ok, sort: '40000' })).toEqual(['sort']);
    expect(categoryErrors({ ...ok, sort: '1.5' })).toEqual(['sort']);
  });

  test('create leaves an empty deep link out', () => {
    expect(
      categoryCreate({
        ...emptyCategoryForm(),
        key: 'groups',
        titleKey: 'help.cat.groups',
        icon: ' users ',
        reason: 'New area',
      }),
    ).toEqual({
      key: 'groups',
      title_key: 'help.cat.groups',
      icon: 'users',
      sort: 0,
      is_active: true,
      reason: 'New area',
    });
  });

  test('patch: only what changed; null for nothing', () => {
    const base = { ...categoryForm(CATEGORY), reason: 'Reordering' };
    expect(categoryPatch(CATEGORY, base)).toBeNull();
    expect(categoryPatch(CATEGORY, { ...base, sort: '10', deepLink: 'app://billing' })).toEqual({
      deep_link: 'app://billing',
      sort: 10,
      reason: 'Reordering',
    });
  });
});

describe('articles', () => {
  test('steps one a line, blanks left out; related ids once each', () => {
    expect(stepsOf(' One \n\n Two ')).toEqual(['One', 'Two']);
    expect(relatedOf(`${RELATED}, ${RELATED.toUpperCase()}\n`)).toEqual([RELATED]);
  });

  test('errors', () => {
    expect(articleErrors(emptyArticleForm())).toEqual(['category', 'slug', 'title', 'reason']);
    const ok = { ...articleForm(ARTICLE), reason: 'Clearer steps' };
    expect(articleErrors(ok)).toEqual([]);
    expect(articleErrors({ ...ok, slug: 'Refunds!' })).toEqual(['slug']);
    expect(articleErrors({ ...ok, steps: 'x'.repeat(301) })).toEqual(['steps']);
    expect(articleErrors({ ...ok, related: 'not-an-id' })).toEqual(['related']);
    expect(articleErrors({ ...ok, ctaLabelKey: 'Tap here' })).toEqual(['ctaLabelKey']);
    expect(articleErrors({ ...ok, platforms: [] })).toEqual(['platforms']);
  });

  test('create: a draft in one locale; empty optional fields left out', () => {
    const form = emptyArticleForm({
      category: 'billing',
      slug: 'refunds',
      locale: 'pcm',
      title: 'Refund dey',
      steps: 'Open Settings',
      reason: 'Pidgin version',
    });
    expect(articleCreate(form)).toEqual({
      slug: 'refunds',
      locale: 'pcm',
      category_key: 'billing',
      title: 'Refund dey',
      audience: 'member',
      steps: ['Open Settings'],
      is_popular: false,
      related_ids: [],
      applies_to_plans: [],
      platforms: ['all'],
      reason: 'Pidgin version',
    });
  });

  test('patch: only what changed, a cleared field as null, lists in the API’s order', () => {
    const base = { ...articleForm(ARTICLE), reason: 'Clearer steps' };
    expect(articlePatch(ARTICLE, base)).toBeNull();
    expect(
      articlePatch(ARTICLE, {
        ...base,
        steps: 'Open Settings\nTap Billing\nTap Refund',
        summary: '',
        plans: ['gold', 'free'],
      }),
    ).toEqual({
      summary: null,
      steps: ['Open Settings', 'Tap Billing', 'Tap Refund'],
      applies_to_plans: ['free', 'gold'],
      reason: 'Clearer steps',
    });
    // P-1201: the audience is sent only when it changed.
    expect(articlePatch(ARTICLE, { ...base, audience: 'staff' })).toEqual({
      audience: 'staff',
      reason: 'Clearer steps',
    });
  });
});

describe('the workflow: what the state allows, what holds it back', () => {
  const actions = (over: Partial<HelpArticle>, me = ME) =>
    articleActions({ ...ARTICLE, ...over }, me).map(
      (a) => `${a.action}:${a.permission}${a.blocked ? `:${a.blocked}` : ''}`,
    );

  test('draft: submit and archive; pcm and fr also the native review', () => {
    expect(actions({})).toEqual(['submit:help.manage', 'archive:help.manage']);
    expect(actions({ locale: 'fr' })).toEqual([
      'submit:help.manage',
      'native-review:content.review',
      'archive:help.manage',
    ]);
  });

  test('in review: approve, under content.review_safety for the safety category', () => {
    expect(actions({ status: 'in_review' })).toEqual([
      'approve:content.review',
      'archive:help.manage',
    ]);
    expect(actions({ status: 'in_review', category_key: 'safety' })).toEqual([
      'approve:content.review_safety',
      'archive:help.manage',
    ]);
  });

  test('approve and publish are held for the last editor; approve waits for the native review', () => {
    expect(actions({ status: 'in_review', updated_by: ME })).toEqual([
      'approve:content.review:last_editor',
      'archive:help.manage',
    ]);
    expect(actions({ status: 'in_review', locale: 'pcm' })).toEqual([
      'native-review:content.review',
      'approve:content.review:needs_native_review',
      'archive:help.manage',
    ]);
    expect(
      actions({ status: 'in_review', locale: 'pcm', native_reviewed_at: '2026-12-20T10:00:00Z' }),
    ).toEqual(['native-review:content.review', 'approve:content.review', 'archive:help.manage']);
    expect(actions({ status: 'approved', updated_by: ME })).toEqual([
      'publish:help.manage:last_editor',
      'archive:help.manage',
    ]);
    expect(actions({ status: 'approved' })).toEqual(['publish:help.manage', 'archive:help.manage']);
  });

  test('published: archive only; archived: nothing', () => {
    expect(actions({ status: 'published' })).toEqual(['archive:help.manage']);
    expect(actions({ status: 'archived' })).toEqual([]);
  });
});
