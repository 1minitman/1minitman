import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminFeedbackPageSchema,
  AdminFeedbackQuerySchema,
  AdminFeedbackTicketSchema,
  AdminHelpArticleCreateSchema,
  AdminHelpArticleListQuerySchema,
  AdminHelpArticlePageSchema,
  AdminHelpArticlePatchSchema,
  AdminHelpArticleSchema,
  AdminHelpCategoryCreateSchema,
  AdminHelpCategoryListSchema,
  AdminHelpCategoryParamsSchema,
  AdminHelpCategoryPatchSchema,
  AdminHelpCategorySchema,
  AdminHelpReasonSchema,
  AdminStaffHelpArticleListSchema,
  AdminStaffHelpArticleSchema,
  SupportMacroCreateSchema,
  SupportMacroListQuerySchema,
  SupportMacroListSchema,
  SupportMacroPatchSchema,
  SupportMacroSchema,
  SupportReplyMacroListSchema,
} from '../schemas/admin-help';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { ETagSchema } from '../schemas/primitives';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// `/admin/v1/help/*`, `/admin/v1/support/macros`, `/admin/v1/feedback` (MOD-14-API-04, P-0572;
// ADM A27; MOD-14 plan §4.1, rule 2; TRX-357; coordinator, 15 Dec 2026).

const body = <T>(schema: T) => ({ 'application/json': { schema } });
const json = <T>(schema: T) => ({ content: body(schema), required: true });
const ID = z.object({ id: z.uuid() });
const etag = z.object({ ETag: ETagSchema });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE = [
  ...READ,
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const IF_MATCH = ['precondition_required', 'precondition_failed'] as const;
const ifMatchHeaders = z.object({ 'if-match': z.string().optional() });
// An edit takes an Idempotency-Key as well (P-0994): a retry with the same key returns the first
// answer, even though its If-Match is stale by then.
const editHeaders = IdempotencyHeadersSchema.extend(ifMatchHeaders.shape);
const common = (tag: string, permission: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});

// ---- Categories ------------------------------------------------------------------------------

const CATEGORIES = 'Admin help: categories';

export const adminHelpCategoryListRoute = createRoute({
  ...common(CATEGORIES, 'help.manage'),
  method: 'get',
  path: '/help/categories',
  summary: 'Help categories',
  description: 'Every category, active or not, in `sort` order, each with its `etag`.',
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The categories.', content: body(AdminHelpCategoryListSchema) },
  },
});

export const adminHelpCategoryCreateRoute = createRoute({
  ...common(CATEGORIES, 'help.manage'),
  method: 'post',
  path: '/help/categories',
  summary: 'Add a help category',
  description: 'A key in use is 409 `duplicate`. Audited `help.category.create` with the reason.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminHelpCategoryCreateSchema) },
  responses: {
    ...problemResponses(...WRITE, 'duplicate'),
    201: { description: 'The category.', headers: etag, content: body(AdminHelpCategorySchema) },
  },
});

export const adminHelpCategoryPatchRoute = createRoute({
  ...common(CATEGORIES, 'help.manage'),
  method: 'patch',
  path: '/help/categories/{id}',
  summary: 'Change a help category',
  description:
    '`If-Match` is the category’s `etag` (a hash of the row: the table has no version). A key in ' +
    'use is 409 `duplicate`. Audited `help.category.update`; a change to nothing writes nothing.',
  request: {
    params: AdminHelpCategoryParamsSchema,
    headers: editHeaders,
    body: json(AdminHelpCategoryPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'duplicate', ...IF_MATCH),
    200: { description: 'The category.', headers: etag, content: body(AdminHelpCategorySchema) },
  },
});

// ---- Articles --------------------------------------------------------------------------------

const ARTICLES = 'Admin help: articles';
const WORKFLOW = [...WRITE, 'not_found', 'illegal_state'] as const;

export const adminHelpArticleListRoute = createRoute({
  ...common(ARTICLES, 'help.manage'),
  method: 'get',
  path: '/help/articles',
  summary: 'Help articles',
  description:
    'Every locale row, by status, category key, locale or audience; most recently changed first.',
  request: { query: AdminHelpArticleListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page.', content: body(AdminHelpArticlePageSchema) },
  },
});

export const adminHelpArticleGetRoute = createRoute({
  ...common(ARTICLES, 'help.manage'),
  method: 'get',
  path: '/help/articles/{id}',
  summary: 'A help article',
  description: 'The row as edited (not the live revision). `ETag` is its `version`.',
  request: { params: ID },
  responses: {
    ...problemResponses(...READ, 'not_found'),
    200: { description: 'The article.', headers: etag, content: body(AdminHelpArticleSchema) },
  },
});

export const adminHelpArticleCreateRoute = createRoute({
  ...common(ARTICLES, 'help.manage'),
  method: 'post',
  path: '/help/articles',
  summary: 'Write a help article',
  description:
    'A draft in one locale. A slug already used in that locale is 409 `duplicate`; an unknown ' +
    'category or related article is 422. Audited `help.article.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminHelpArticleCreateSchema) },
  responses: {
    ...problemResponses(...WRITE, 'duplicate'),
    201: { description: 'The draft.', headers: etag, content: body(AdminHelpArticleSchema) },
  },
});

export const adminHelpArticlePatchRoute = createRoute({
  ...common(ARTICLES, 'help.manage'),
  method: 'patch',
  path: '/help/articles/{id}',
  summary: 'Edit a help article',
  description:
    '`If-Match` is the `version`. Every edit raises the version; an article in review, approved, ' +
    'published or archived goes back to draft (its approval and native review are void), while a ' +
    'published one keeps serving its live revision until the next publish. You become its last ' +
    'editor, so you cannot approve or publish it. Audited `help.article.update`.',
  request: { params: ID, headers: editHeaders, body: json(AdminHelpArticlePatchSchema) },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'duplicate', ...IF_MATCH),
    200: { description: 'The article.', headers: etag, content: body(AdminHelpArticleSchema) },
  },
});

// ---- Staff help (P-1201, TRX-975; coordinator, 28 Dec 2026, ruling 1) ------------------------

const STAFF_HELP = 'Admin help: staff help';
/** Any signed-in admin: no permission, as `GET /admin/v1/me`. */
const staffHelp = {
  tags: [STAFF_HELP],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: null,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminStaffHelpArticleListRoute = createRoute({
  ...staffHelp,
  method: 'get',
  path: '/help/staff-articles',
  summary: 'Staff help articles',
  description:
    'Every live staff-audience article (TRX-108), in every locale, from its live revision; by ' +
    'category order, then title. Any signed-in admin: no permission.',
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS),
    200: { description: 'The articles.', content: body(AdminStaffHelpArticleListSchema) },
  },
});

export const adminStaffHelpArticleGetRoute = createRoute({
  ...staffHelp,
  method: 'get',
  path: '/help/staff-articles/{id}',
  summary: 'A staff help article',
  description:
    'One live staff-audience article from its live revision; 404 for a member article, a draft ' +
    'never published, an archived article or an unknown id. Any signed-in admin: no permission.',
  request: { params: ID },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The article.', content: body(AdminStaffHelpArticleSchema) },
  },
});

const workflow = (args: {
  path: string;
  permission: string;
  summary: string;
  description: string;
}) =>
  createRoute({
    ...common(ARTICLES, args.permission),
    method: 'post',
    path: `/help/articles/{id}/${args.path}`,
    summary: args.summary,
    description: args.description,
    request: { params: ID, headers: IdempotencyHeadersSchema, body: json(AdminHelpReasonSchema) },
    responses: {
      ...problemResponses(...WORKFLOW),
      200: { description: 'The article.', headers: etag, content: body(AdminHelpArticleSchema) },
    },
  });

export const adminHelpArticleSubmitRoute = workflow({
  path: 'submit',
  permission: 'help.manage',
  summary: 'Send a help article for review',
  description: 'Draft to in review; otherwise 409 `illegal_state`. Audited `help.article.submit`.',
});

export const adminHelpArticleNativeReviewRoute = workflow({
  path: 'native-review',
  permission: 'content.review',
  summary: 'Record the native-speaker review',
  description:
    'For a `pcm` or `fr` article in draft or in review (rule 2); an `en` article, or any other ' +
    'status, is 409 `illegal_state`. Audited `help.article.native_review`.',
});

export const adminHelpArticleApproveRoute = workflow({
  path: 'approve',
  permission: 'content.review',
  summary: 'Approve a help article',
  description:
    'In review to approved, setting `last_reviewed_at` (rule 2). Needs `content.review`, or ' +
    '`content.review_safety` for an article in the `safety` category. The last editor cannot ' +
    'approve (403 `permission`); a `pcm` or `fr` article needs its native review first (409 ' +
    '`illegal_state`). Audited `help.article.approve`.',
});

export const adminHelpArticlePublishRoute = workflow({
  path: 'publish',
  permission: 'help.manage',
  summary: 'Publish a help article',
  description:
    'Approved to published; the database writes the live revision members read. The last editor ' +
    'cannot publish (403 `permission`); an article not approved is 409 `illegal_state`. Audited ' +
    '`help.article.publish`.',
});

export const adminHelpArticleArchiveRoute = workflow({
  path: 'archive',
  permission: 'help.manage',
  summary: 'Archive a help article',
  description:
    'Takes it offline: members no longer see it. An archived article is 409 `illegal_state`. ' +
    'Audited `help.article.archive`.',
});

// ---- Support macros --------------------------------------------------------------------------

const MACROS = 'Admin support: macros';

export const adminSupportMacroListRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'get',
  path: '/support/macros',
  summary: 'Support reply macros',
  description: 'The support macros only (never the safety ones), by name.',
  request: { query: SupportMacroListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The macros.', content: body(SupportMacroListSchema) },
  },
});

export const adminSupportReplyMacroListRoute = createRoute({
  ...common(MACROS, 'support.tickets'),
  method: 'get',
  path: '/support/reply-macros',
  summary: 'Macros to insert into a reply',
  description:
    'The active support macros, by name, for an agent writing a reply (P-0761, GAP-MOD14-62): ' +
    'read-only, under `support.tickets`. Inactive and safety macros are never listed; changing ' +
    'macros stays `macros.manage` (`/support/macros`).',
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The macros.', content: body(SupportReplyMacroListSchema) },
  },
});

export const adminSupportMacroCreateRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'post',
  path: '/support/macros',
  summary: 'Add a support macro',
  description:
    'ICU text per locale (`en` required) whose only placeholder is `{nickname}`; any other is 422 ' +
    'on `body.<locale>`. A name in use is 409 `duplicate`. Audited `support.macro.create`.',
  request: { headers: IdempotencyHeadersSchema, body: json(SupportMacroCreateSchema) },
  responses: {
    ...problemResponses(...WRITE, 'duplicate'),
    201: { description: 'The macro.', headers: etag, content: body(SupportMacroSchema) },
  },
});

export const adminSupportMacroPatchRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'patch',
  path: '/support/macros/{id}',
  summary: 'Change a support macro',
  description:
    '`If-Match` is the macro’s `updated_at` in microseconds (its `ETag`). Audited ' +
    '`support.macro.update`; a change to nothing writes nothing.',
  request: { params: ID, headers: editHeaders, body: json(SupportMacroPatchSchema) },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'duplicate', ...IF_MATCH),
    200: { description: 'The macro.', headers: etag, content: body(SupportMacroSchema) },
  },
});

export const adminSupportMacroDeleteRoute = createRoute({
  ...common(MACROS, 'macros.manage'),
  method: 'delete',
  path: '/support/macros/{id}',
  summary: 'Delete a support macro',
  description: 'Audited `support.macro.delete`.',
  request: { params: ID, headers: IdempotencyHeadersSchema, body: json(AdminHelpReasonSchema) },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'illegal_state'),
    204: { description: 'Deleted.' },
  },
});

// ---- Feedback --------------------------------------------------------------------------------

export const adminFeedbackListRoute = createRoute({
  ...common('Admin support: feedback', 'support.tickets'),
  method: 'get',
  path: '/feedback',
  summary: 'Member feedback',
  description:
    'By rating, screen, platform, app version and time, newest first, with weekly counts and ' +
    'average ratings under the same filters. A country-scoped admin sees feedback from members ' +
    'of their countries only. Members are named by id only.',
  request: { query: AdminFeedbackQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page and the weeks.', content: body(AdminFeedbackPageSchema) },
  },
});

export const adminFeedbackTicketCreateRoute = createRoute({
  ...common('Admin support: feedback', 'support.tickets'),
  method: 'post',
  path: '/feedback/{id}/ticket',
  summary: 'Open a support ticket from feedback',
  description:
    '[ADM A27] "Create ticket from feedback" (P-1323, GAP-MOD14-43): a new ticket with channel ' +
    '`feedback` for the member who wrote it, waiting for an agent, with their text (if any) as ' +
    'its first message. One ticket per feedback row: a second request answers 409 ' +
    '`already_requested`. Feedback whose member is gone cannot open one (409 `illegal_state`). ' +
    "Feedback outside the admin's country scope is not found. Audited `support.ticket_from_feedback`.",
  request: { params: ID, headers: IdempotencyHeadersSchema },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'already_requested', 'illegal_state'),
    201: { description: 'The ticket opened.', content: body(AdminFeedbackTicketSchema) },
  },
});
