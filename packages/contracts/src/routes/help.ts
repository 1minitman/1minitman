import { createRoute, z } from '@hono/zod-openapi';
import {
  HelpArticlePageSchema,
  HelpArticleSchema,
  HelpCategoriesSchema,
  HelpListQuerySchema,
  HelpLocaleQuerySchema,
  HelpVoteSchema,
} from '../schemas/help';
import {
  MEMBER_TOKEN_SECURITY,
  NO_AUTH,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from './operation';
import { HELP_VOTE_MEMBER_STATUSES, memberGuardProblems } from './member-guard';

// `/v1/help` (MOD-14-API-01, P-0540; MOD-14 plan §4.1; rules 1, 3; TRX-325).

const TAG = 'Help';
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const SLUG = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,80}$/) });

export const helpCategoriesRoute = createRoute({
  method: 'get',
  path: '/help/categories',
  tags: [TAG],
  summary: 'Help topics',
  description:
    'Active categories in `sort` order (H1, W32). `title_key` is translated by the client.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: HelpLocaleQuerySchema },
  responses: {
    ...problemResponses('validation', 'dependency_unavailable'),
    200: { description: 'The categories.', content: json(HelpCategoriesSchema) },
  },
});

export const helpArticlesRoute = createRoute({
  method: 'get',
  path: '/help/articles',
  tags: [TAG],
  summary: 'Help articles',
  description:
    'Published articles in their live revision only (rule 1), in the locale asked for, else in ' +
    'English with `fallback: true`. `q` matches the title, summary and body, ignoring accents on ' +
    'both sides (TRX-085 interim); by category `key`, or popular ones. 20 a page, in slug order.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: HelpListQuerySchema },
  responses: {
    ...problemResponses('validation', 'dependency_unavailable'),
    200: { description: 'One page of articles.', content: json(HelpArticlePageSchema) },
  },
});

export const helpArticleRoute = createRoute({
  method: 'get',
  path: '/help/articles/{slug}',
  tags: [TAG],
  summary: 'A help article',
  description:
    'The live revision in the locale asked for, else in English with `fallback: true`; 404 when ' +
    'neither is live. Each read counts a view. `rating` only once the article has enough votes ' +
    '(`help.min_votes_for_rate`; none while unset).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: SLUG, query: HelpLocaleQuerySchema },
  responses: {
    ...problemResponses('validation', 'not_found', 'dependency_unavailable'),
    200: { description: 'The article.', content: json(HelpArticleSchema) },
  },
});

export const helpVoteRoute = createRoute({
  method: 'post',
  path: '/help/articles/{slug}/vote',
  tags: [TAG],
  summary: 'Was this helpful?',
  description:
    'One vote per member, or per visit without a member token (`visit_id`, DEC-039; only its hash ' +
    'is kept), per article; voting again changes the answer. The counters move with the vote ' +
    '(rule 3). No rate-limit policy covers it yet (GAP-MOD14-22). A suspended or banned member ' +
    'may vote, as they may read (GAP-MOD14-64).',
  security: [{}, ...MEMBER_TOKEN_SECURITY],
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: SLUG,
    /** The locale of the article voted on, as it was read. */
    query: HelpLocaleQuerySchema,
    body: { content: json(HelpVoteSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(HELP_VOTE_MEMBER_STATUSES),
      'validation',
      'not_found',
      'dependency_unavailable',
    ),
    204: { description: 'Recorded.' },
  },
});
