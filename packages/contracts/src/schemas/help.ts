import { z } from '@hono/zod-openapi';
import { AppLocaleSchema, CursorSchema } from './primitives';

// Member help (MOD-14-API-01, P-0540; MOD-14 plan §4.1, rules 1, 3; TRX-325). H1, H1A and W32 read
// the help centre: active categories, and published articles in their live revision, falling back
// to English with `fallback: true` where a locale has none (rule 1). "Was this helpful?" casts one
// vote per member, or per visit for a visitor (DEC-039), and moves the counters (rule 3).

export const HelpCategorySchema = z
  .object({
    key: z.string(),
    /** An i18n key; the client translates it. */
    title_key: z.string(),
    icon: z.string(),
    deep_link: z.string().nullable(),
  })
  .openapi('HelpCategory');

export const HelpCategoriesSchema = z
  .object({ items: z.array(HelpCategorySchema) })
  .openapi('HelpCategories');

export const HelpListQuerySchema = z
  .object({
    /** Words to find in the title, summary or body; accents are ignored on both sides. */
    q: z.string().trim().min(1).max(100).optional(),
    /** A category `key`. */
    category: z.string().min(1).max(60).optional(),
    popular: z.enum(['true', 'false']).optional(),
    locale: AppLocaleSchema.default('en'),
    cursor: CursorSchema.optional(),
  })
  .openapi('HelpListQuery');

export const HelpLocaleQuerySchema = z
  .object({ locale: AppLocaleSchema.default('en') })
  .openapi('HelpLocaleQuery');

export const HelpArticleSummarySchema = z
  .object({
    slug: z.string(),
    /** The locale served: the one asked for, or `en` when it has no published article. */
    locale: AppLocaleSchema,
    fallback: z.boolean(),
    category_key: z.string(),
    title: z.string(),
    summary: z.string().nullable(),
    is_popular: z.boolean(),
    last_reviewed_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('HelpArticleSummary');

export const HelpArticlePageSchema = z
  .object({
    /** In `slug` order, at most 20; `next_cursor` is null on the last page. */
    items: z.array(HelpArticleSummarySchema),
    next_cursor: z.string().nullable(),
  })
  .openapi('HelpArticlePage');

export const HelpArticleSchema = z
  .object({
    /**
     * The article served (in the locale served), P-1215 (TRX-989): H1A sends it as
     * `help_article_id` on the ticket its "No → Chat with us" opens (MOD-14 plan, H1A).
     */
    id: z.uuid(),
    ...HelpArticleSummarySchema.shape,
    steps: z.array(z.unknown()),
    body_md: z.string().nullable(),
    cta_label_key: z.string().nullable(),
    cta_deep_link: z.string().nullable(),
    /** At most three related articles, by slug, that are live. */
    related: z.array(z.string()),
    applies_to_plans: z.array(z.enum(['free', 'premium', 'gold'])),
    platforms: z.array(z.enum(['ios', 'android', 'all'])),
    /**
     * The vote counts, only once the article has at least `help.min_votes_for_rate` votes; absent
     * while that key is unset (GAP-MOD14-21) or below it.
     */
    rating: z.object({ helpful_yes: z.number().int(), helpful_no: z.number().int() }).optional(),
  })
  .openapi('HelpArticle');

/** A random per-visit id the website keeps in `sessionStorage` (DEC-039); never stored as sent. */
export const VISIT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const HelpVoteSchema = z
  .strictObject({
    helpful: z.boolean(),
    opened_chat: z.boolean().default(false),
    /** Required without a member token; ignored with one. */
    visit_id: z.string().regex(VISIT_ID_PATTERN).optional(),
  })
  .openapi('HelpVote');
