import {
  CONTENT_STATUSES,
  HELP_AUDIENCES,
  HELP_CATEGORY_KEY_PATTERN,
  HELP_I18N_KEY_PATTERN,
  HELP_PLANS,
  HELP_PLATFORMS,
  HELP_SLUG_PATTERN,
  type AdminHelpArticleSchema,
  type AdminHelpArticleSummarySchema,
  type AdminHelpCategorySchema,
  type AdminStaffHelpArticleSchema,
  type AdminStaffHelpArticleSummarySchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// A27's help centre for staff (MOD-14-ADM, P-0743; MOD-14-API-04, P-0572; MOD-14 plan rule 2):
// categories, and articles, one row per locale (a slug in en, pcm and fr is three rows), through
// draft → in review → (native review for pcm and fr) → approved → published → archived. The API
// holds every rule (the last editor cannot approve or publish; a safety article needs
// content.review_safety); the console says so before the agent presses, never instead.
// P-1201 (TRX-975, TRX-108): each article is for members (the app, the website) or for staff (the
// console's Help page, every signed-in admin); A27 writes and filters the audience.

export type HelpCategory = z.infer<typeof AdminHelpCategorySchema>;
export type HelpArticleSummary = z.infer<typeof AdminHelpArticleSummarySchema>;
export type HelpArticle = z.infer<typeof AdminHelpArticleSchema>;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export type HelpLocale = 'en' | 'pcm' | 'fr';
export type HelpPlan = (typeof HELP_PLANS)[number];
export type HelpPlatform = (typeof HELP_PLATFORMS)[number];
export type HelpAudience = (typeof HELP_AUDIENCES)[number];
export type StaffHelpArticleSummary = z.infer<typeof AdminStaffHelpArticleSummarySchema>;
export type StaffHelpArticle = z.infer<typeof AdminStaffHelpArticleSchema>;

export { CONTENT_STATUSES, HELP_AUDIENCES, HELP_PLANS, HELP_PLATFORMS };
export const HELP_LOCALES: readonly HelpLocale[] = ['en', 'pcm', 'fr'];

/** The articles page's URL filters. */
export interface HelpSearch {
  status?: ContentStatus;
  category?: string;
  locale?: HelpLocale;
  audience?: HelpAudience;
}

export const helpSearch = (raw: Record<string, unknown>): HelpSearch => {
  const search: HelpSearch = {};
  if (CONTENT_STATUSES.includes(raw.status as ContentStatus)) {
    search.status = raw.status as ContentStatus;
  }
  if (typeof raw.category === 'string' && HELP_CATEGORY_KEY_PATTERN.test(raw.category)) {
    search.category = raw.category;
  }
  if (HELP_LOCALES.includes(raw.locale as HelpLocale)) search.locale = raw.locale as HelpLocale;
  if (HELP_AUDIENCES.includes(raw.audience as HelpAudience)) {
    search.audience = raw.audience as HelpAudience;
  }
  return search;
};

/** "Was this helpful?" as a whole percentage of the answers; null before any answer. */
export const helpfulPercent = (yes: number, no: number): number | null =>
  yes + no === 0 ? null : Math.round((yes * 100) / (yes + no));

// ---- Categories --------------------------------------------------------------------------------

export interface CategoryForm {
  key: string;
  titleKey: string;
  icon: string;
  deepLink: string;
  sort: string;
  active: boolean;
  reason: string;
}

export const emptyCategoryForm = (): CategoryForm => ({
  key: '',
  titleKey: '',
  icon: '',
  deepLink: '',
  sort: '0',
  active: true,
  reason: '',
});

export const categoryForm = (category: HelpCategory): CategoryForm => ({
  key: category.key,
  titleKey: category.title_key,
  icon: category.icon,
  deepLink: category.deep_link ?? '',
  sort: String(category.sort),
  active: category.is_active,
  reason: '',
});

export type CategoryField = 'key' | 'titleKey' | 'icon' | 'deepLink' | 'sort' | 'reason';

const SORT = /^-?\d{1,5}$/;

export const categoryErrors = (form: CategoryForm): CategoryField[] => {
  const errors: CategoryField[] = [];
  if (!HELP_CATEGORY_KEY_PATTERN.test(form.key)) errors.push('key');
  if (form.titleKey.length > 120 || !HELP_I18N_KEY_PATTERN.test(form.titleKey)) {
    errors.push('titleKey');
  }
  const icon = form.icon.trim();
  if (icon.length < 1 || icon.length > 40) errors.push('icon');
  if (form.deepLink.trim().length > 120) errors.push('deepLink');
  const sort = Number(form.sort);
  if (!SORT.test(form.sort.trim()) || sort < -32768 || sort > 32767) errors.push('sort');
  if (form.reason.trim().length < 5) errors.push('reason');
  return errors;
};

export const categoryCreate = (form: CategoryForm) => {
  const deepLink = form.deepLink.trim();
  return {
    key: form.key,
    title_key: form.titleKey,
    icon: form.icon.trim(),
    ...(deepLink ? { deep_link: deepLink } : {}),
    sort: Number(form.sort),
    is_active: form.active,
    reason: form.reason.trim(),
  };
};

/** Only what changed, with the reason; null when nothing did. */
export const categoryPatch = (category: HelpCategory, form: CategoryForm) => {
  const patch: Record<string, unknown> = {};
  if (form.key !== category.key) patch.key = form.key;
  if (form.titleKey !== category.title_key) patch.title_key = form.titleKey;
  if (form.icon.trim() !== category.icon) patch.icon = form.icon.trim();
  const deepLink = form.deepLink.trim() || null;
  if (deepLink !== category.deep_link) patch.deep_link = deepLink;
  if (Number(form.sort) !== category.sort) patch.sort = Number(form.sort);
  if (form.active !== category.is_active) patch.is_active = form.active;
  return Object.keys(patch).length === 0 ? null : { ...patch, reason: form.reason.trim() };
};

// ---- Articles ----------------------------------------------------------------------------------

export interface ArticleForm {
  category: string;
  slug: string;
  locale: HelpLocale;
  title: string;
  audience: HelpAudience;
  summary: string;
  /** One step a line, as the editor shows them. */
  steps: string;
  body: string;
  ctaLabelKey: string;
  ctaDeepLink: string;
  popular: boolean;
  /** Article ids, separated by spaces, commas or lines. */
  related: string;
  plans: HelpPlan[];
  platforms: HelpPlatform[];
  reason: string;
}

export const emptyArticleForm = (over: Partial<ArticleForm> = {}): ArticleForm => ({
  category: '',
  slug: '',
  locale: 'en',
  title: '',
  audience: 'member',
  summary: '',
  steps: '',
  body: '',
  ctaLabelKey: '',
  ctaDeepLink: '',
  popular: false,
  related: '',
  plans: [],
  platforms: ['all'],
  reason: '',
  ...over,
});

export const articleForm = (article: HelpArticle): ArticleForm => ({
  category: article.category_key,
  slug: article.slug,
  locale: article.locale,
  title: article.title,
  audience: article.audience,
  summary: article.summary ?? '',
  steps: article.steps.filter((step): step is string => typeof step === 'string').join('\n'),
  body: article.body_md ?? '',
  ctaLabelKey: article.cta_label_key ?? '',
  ctaDeepLink: article.cta_deep_link ?? '',
  popular: article.is_popular,
  related: article.related_ids.join('\n'),
  plans: [...article.applies_to_plans],
  platforms: [...article.platforms],
  reason: '',
});

/** The steps as the API takes them: one a line, blank lines left out. */
export const stepsOf = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The related ids typed, in order, once each. */
export const relatedOf = (text: string): string[] => [
  ...new Set(
    text
      .split(/[\s,]+/)
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item !== ''),
  ),
];

export type ArticleField =
  | 'category'
  | 'slug'
  | 'title'
  | 'summary'
  | 'steps'
  | 'body'
  | 'ctaLabelKey'
  | 'ctaDeepLink'
  | 'related'
  | 'platforms'
  | 'reason';

export const articleErrors = (form: ArticleForm): ArticleField[] => {
  const errors: ArticleField[] = [];
  if (!HELP_CATEGORY_KEY_PATTERN.test(form.category)) errors.push('category');
  if (!HELP_SLUG_PATTERN.test(form.slug)) errors.push('slug');
  const title = form.title.trim();
  if (title.length < 3 || title.length > 80) errors.push('title');
  if (form.summary.trim().length > 160) errors.push('summary');
  const steps = stepsOf(form.steps);
  if (steps.length > 50 || steps.some((step) => step.length > 300)) errors.push('steps');
  if (form.body.trim().length > 20000) errors.push('body');
  const label = form.ctaLabelKey.trim();
  if (label && (label.length > 120 || !HELP_I18N_KEY_PATTERN.test(label))) {
    errors.push('ctaLabelKey');
  }
  if (form.ctaDeepLink.trim().length > 120) errors.push('ctaDeepLink');
  const related = relatedOf(form.related);
  if (related.length > 3 || related.some((id) => !UUID.test(id))) errors.push('related');
  if (form.platforms.length === 0) errors.push('platforms');
  if (form.reason.trim().length < 5) errors.push('reason');
  return errors;
};

const orNull = (text: string) => text.trim() || null;

/** The article's fields as the API takes them (without slug, locale and reason). */
const articleFields = (form: ArticleForm) => ({
  category_key: form.category,
  title: form.title.trim(),
  audience: form.audience,
  summary: orNull(form.summary),
  steps: stepsOf(form.steps),
  body_md: orNull(form.body),
  cta_label_key: orNull(form.ctaLabelKey),
  cta_deep_link: orNull(form.ctaDeepLink),
  is_popular: form.popular,
  related_ids: relatedOf(form.related),
  applies_to_plans: HELP_PLANS.filter((plan) => form.plans.includes(plan)),
  platforms: HELP_PLATFORMS.filter((platform) => form.platforms.includes(platform)),
});

/** A new draft: empty optional fields are left out. */
export const articleCreate = (form: ArticleForm) => {
  const fields = articleFields(form);
  return {
    slug: form.slug,
    locale: form.locale,
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null)),
    reason: form.reason.trim(),
  };
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only what changed (slug included; never the locale), with the reason; null when nothing did. */
export const articlePatch = (article: HelpArticle, form: ArticleForm) => {
  const fields = articleFields(form);
  const was: Record<keyof typeof fields, unknown> = {
    category_key: article.category_key,
    title: article.title,
    audience: article.audience,
    summary: article.summary,
    steps: article.steps,
    body_md: article.body_md,
    cta_label_key: article.cta_label_key,
    cta_deep_link: article.cta_deep_link,
    is_popular: article.is_popular,
    related_ids: article.related_ids,
    applies_to_plans: article.applies_to_plans,
    platforms: article.platforms,
  };
  const patch: Record<string, unknown> = {};
  if (form.slug !== article.slug) patch.slug = form.slug;
  for (const [key, value] of Object.entries(fields) as [keyof typeof fields, unknown][]) {
    if (!same(value, was[key])) patch[key] = value;
  }
  return Object.keys(patch).length === 0 ? null : { ...patch, reason: form.reason.trim() };
};

// ---- The workflow ------------------------------------------------------------------------------

export type HelpAction = 'submit' | 'native-review' | 'approve' | 'publish' | 'archive';

/** Why an action is held back, as a message key's last part; absent when it may be pressed. */
export type ActionBlock = 'last_editor' | 'needs_native_review' | undefined;

export interface ActionState {
  action: HelpAction;
  /** The permission the API checks for this action on this article. */
  permission: string;
  blocked: ActionBlock;
}

/** The safety category's articles are approved under their own permission (rule 2, P-0572). */
export const SAFETY_CATEGORY = 'safety';

/**
 * The workflow actions this article is in a state for, with the permission each needs and what,
 * if anything, holds it back for this admin. Which actions the admin may press is the caller's
 * (their permissions); the API refuses anything else.
 */
export const articleActions = (article: HelpArticle, me: string | undefined): ActionState[] => {
  const lastEditor = me !== undefined && article.updated_by === me;
  const native = article.locale !== 'en';
  const out: ActionState[] = [];
  if (article.status === 'draft') {
    out.push({ action: 'submit', permission: 'help.manage', blocked: undefined });
  }
  if (native && (article.status === 'draft' || article.status === 'in_review')) {
    out.push({ action: 'native-review', permission: 'content.review', blocked: undefined });
  }
  if (article.status === 'in_review') {
    out.push({
      action: 'approve',
      permission:
        article.category_key === SAFETY_CATEGORY ? 'content.review_safety' : 'content.review',
      blocked: lastEditor
        ? 'last_editor'
        : native && article.native_reviewed_at === null
          ? 'needs_native_review'
          : undefined,
    });
  }
  if (article.status === 'approved') {
    out.push({
      action: 'publish',
      permission: 'help.manage',
      blocked: lastEditor ? 'last_editor' : undefined,
    });
  }
  if (article.status !== 'archived') {
    out.push({ action: 'archive', permission: 'help.manage', blocked: undefined });
  }
  return out;
};

/** The ETag of an article: its `version`, quoted, as the API sets it. */
export const articleEtag = (article: Pick<HelpArticle, 'version'>) => `"${article.version}"`;

/** A category's `If-Match`: its `etag` (a hash of the row), quoted. */
export const categoryEtag = (category: Pick<HelpCategory, 'etag'>) => `"${category.etag}"`;
