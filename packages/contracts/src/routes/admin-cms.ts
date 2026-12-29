import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminCmsBlockCreateSchema,
  AdminCmsBlockListQuerySchema,
  AdminCmsBlockPageSchema,
  AdminCmsBlockPatchSchema,
  AdminCmsBlockSchema,
  AdminCmsPageCreateSchema,
  AdminCmsPageListQuerySchema,
  AdminCmsPagePageSchema,
  AdminCmsPagePatchSchema,
  AdminCmsPageSchema,
  AdminCmsRevisionListSchema,
  AdminCmsScheduleSchema,
  AdminCmsSectionsPutSchema,
  AdminCmsSectionsSchema,
  AdminCmsStepSchema,
  type CmsWorkflowStep,
} from '../schemas/admin-cms';
import {
  AdminCmsAuthorCreateSchema,
  AdminCmsAuthorListQuerySchema,
  AdminCmsAuthorPageSchema,
  AdminCmsAuthorPatchSchema,
  AdminCmsAuthorSchema,
  AdminCmsFaqCreateSchema,
  AdminCmsFaqListQuerySchema,
  AdminCmsFaqPageSchema,
  AdminCmsFaqPatchSchema,
  AdminCmsFaqSchema,
  AdminCmsJournalArticleCreateSchema,
  AdminCmsJournalArticleListQuerySchema,
  AdminCmsJournalArticlePageSchema,
  AdminCmsJournalArticlePatchSchema,
  AdminCmsJournalArticleSchema,
  AdminCmsJournalCategoryListSchema,
  AdminCmsJournalCategoryPatchSchema,
  AdminCmsJournalCategorySchema,
  AdminCmsPressCreateSchema,
  AdminCmsPressLinkCheckSchema,
  AdminCmsPressListQuerySchema,
  AdminCmsPressPageSchema,
  AdminCmsPressPatchSchema,
  AdminCmsPressSchema,
  AdminCmsInvestorDocumentCreateSchema,
  AdminCmsInvestorDocumentListQuerySchema,
  AdminCmsInvestorDocumentPageSchema,
  AdminCmsInvestorDocumentPatchSchema,
  AdminCmsInvestorDocumentSchema,
  AdminCmsJobCreateSchema,
  AdminCmsJobListQuerySchema,
  AdminCmsJobPageSchema,
  AdminCmsJobPatchSchema,
  AdminCmsJobSchema,
  AdminCmsStoryConsentListSchema,
  AdminCmsStoryCreateSchema,
  AdminCmsStoryListQuerySchema,
  AdminCmsStoryPageSchema,
  AdminCmsStoryPatchSchema,
  AdminCmsStoryPhotoRemoveSchema,
  AdminCmsStoryPhotosPromoteSchema,
  AdminCmsStoryPhotosSchema,
  AdminCmsStorySchema,
} from '../schemas/admin-cms-collections';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A28 pages, sections and blocks (MOD-15-API-02, P-0571; TRX-356; plan §4.1, rules 1–5). Every
// write takes a reason, an `Idempotency-Key`, and on an existing row `If-Match` with its `ETag`
// (412 when it changed). Block content is checked on save and again on publish: a kind no source
// defines (GAP-MOD15-20) or a legacy kind is 422. A workflow step the content workflow does not
// allow is 409 `illegal_state`; approving your own last edit is 403 `permission`.

const TAG = ['Admin CMS'];
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'validation'] as const;
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const EDIT_PROBLEMS = [
  ...WRITE_PROBLEMS,
  'not_found',
  'illegal_state',
  'precondition_required',
  'precondition_failed',
] as const satisfies readonly ProblemCode[];

const id = z.object({ id: z.uuid() });
const revision = z.object({ id: z.uuid(), rev: z.uuid() });
const editHeaders = IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape);
const common = { tags: TAG, security: ADMIN_SESSION_SECURITY, [RATE_LIMIT_POLICY_EXTENSION]: null };

/** Who may take each workflow step, and what it does. */
export const CMS_STEP_PERMISSIONS: Record<CmsWorkflowStep | 'native-review', string> = {
  submit: 'content.manage',
  approve: 'content.review',
  return: 'content.review',
  publish: 'content.publish',
  schedule: 'content.publish',
  unpublish: 'content.publish',
  archive: 'content.manage',
  'native-review': 'content.review',
};
const STEP_TEXT: Record<CmsWorkflowStep | 'native-review', string> = {
  submit: 'A draft goes to review.',
  approve: 'An item in review is approved; the approver cannot be its last editor (403).',
  return: 'An item in review, approved or scheduled goes back to draft, with an optional comment.',
  publish:
    'An approved (or due, scheduled) item is published: its content is checked again and a publish snapshot is written; the website serves only that snapshot.',
  schedule: 'An approved item is scheduled for a future `publish_at`.',
  unpublish: 'A published item is archived; the website stops serving it.',
  archive: 'A draft, an item in review or an approved item is archived.',
  'native-review':
    'Records the native-speaker review a `pcm` or `fr` row needs before it publishes (GAP-MOD15-21); refused for `en`.',
};

interface ResourceDef {
  noun: string;
  path: string;
  row: z.ZodType;
  page: z.ZodType;
  listQuery: z.ZodObject;
  create: z.ZodType;
  patch: z.ZodType;
  /** False for a table with no locale (`press_items`): it takes no native review. */
  localised?: boolean;
  /** Publishing may meet a unique rule of published rows (one featured article): 409. */
  publishMayDuplicate?: boolean;
}

const resourceRoutes = (def: ResourceDef) => {
  const one = `${def.path}/{id}`;
  const rowContent = { 'application/json': { schema: def.row } };
  const step = (name: CmsWorkflowStep | 'native-review') =>
    createRoute({
      ...common,
      method: 'post',
      path: `${one}/${name}`,
      summary: `${name[0]!.toUpperCase()}${name.slice(1).replace('-', ' ')} a ${def.noun}`,
      description: STEP_TEXT[name],
      [ADMIN_PERMISSION_EXTENSION]: CMS_STEP_PERMISSIONS[name],
      request: {
        params: id,
        headers: editHeaders,
        body: json(name === 'schedule' ? AdminCmsScheduleSchema : AdminCmsStepSchema),
      },
      responses: {
        ...problemResponses(
          ...EDIT_PROBLEMS,
          ...(name === 'publish' && def.publishMayDuplicate ? (['duplicate'] as const) : []),
        ),
        200: { description: `The ${def.noun}, with its new \`ETag\`.`, content: rowContent },
      },
    });
  return {
    list: createRoute({
      ...common,
      method: 'get',
      path: def.path,
      summary: `List ${def.noun}s`,
      description: 'Newest change first, filtered by status, kind or template, and locale.',
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { query: def.listQuery },
      responses: {
        ...problemResponses(...READ_PROBLEMS),
        200: {
          description: `The ${def.noun}s.`,
          content: { 'application/json': { schema: def.page } },
        },
      },
    }),
    get: createRoute({
      ...common,
      method: 'get',
      path: one,
      summary: `One ${def.noun}`,
      description: 'The row, with its `ETag`.',
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { params: id },
      responses: {
        ...problemResponses(...READ_PROBLEMS, 'not_found'),
        200: { description: `The ${def.noun}.`, content: rowContent },
      },
    }),
    create: createRoute({
      ...common,
      method: 'post',
      path: def.path,
      summary: `Create a ${def.noun}`,
      description: `A draft. Its slug or key already in use for the locale is 409 \`duplicate\`.`,
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { headers: IdempotencyHeadersSchema, body: json(def.create) },
      responses: {
        ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'not_found'),
        201: { description: `The new ${def.noun}, with its \`ETag\`.`, content: rowContent },
      },
    }),
    patch: createRoute({
      ...common,
      method: 'patch',
      path: one,
      summary: `Edit a ${def.noun}`,
      description:
        'Saves a new version. An approved, scheduled or published item becomes a draft again; the website keeps serving its publish snapshot until the next publish.',
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { params: id, headers: editHeaders, body: json(def.patch) },
      responses: {
        ...problemResponses(...EDIT_PROBLEMS, 'duplicate'),
        200: { description: `The ${def.noun}, with its new \`ETag\`.`, content: rowContent },
      },
    }),
    steps: {
      submit: step('submit'),
      approve: step('approve'),
      return: step('return'),
      publish: step('publish'),
      schedule: step('schedule'),
      unpublish: step('unpublish'),
      archive: step('archive'),
      ...(def.localised === false ? {} : { 'native-review': step('native-review') }),
    } as Record<CmsWorkflowStep, ReturnType<typeof step>> &
      Partial<Record<'native-review', ReturnType<typeof step>>>,
    revisions: createRoute({
      ...common,
      method: 'get',
      path: `${one}/revisions`,
      summary: `A ${def.noun}'s revisions`,
      description: 'Newest first: saves, submissions, approvals, publishes and restores.',
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { params: id },
      responses: {
        ...problemResponses(...READ_PROBLEMS, 'not_found'),
        200: {
          description: 'The revisions.',
          content: { 'application/json': { schema: AdminCmsRevisionListSchema } },
        },
      },
    }),
    restore: createRoute({
      ...common,
      method: 'post',
      path: `${one}/revisions/{rev}/restore`,
      summary: `Restore a ${def.noun} revision`,
      description: "Copies the revision's content into a new draft version.",
      [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
      request: { params: revision, headers: editHeaders, body: json(AdminCmsStepSchema) },
      responses: {
        ...problemResponses(...EDIT_PROBLEMS),
        200: { description: `The ${def.noun}, with its new \`ETag\`.`, content: rowContent },
      },
    }),
  };
};

export const adminCmsPageRoutes = resourceRoutes({
  noun: 'page',
  path: '/cms/pages',
  row: AdminCmsPageSchema,
  page: AdminCmsPagePageSchema,
  listQuery: AdminCmsPageListQuerySchema,
  create: AdminCmsPageCreateSchema,
  patch: AdminCmsPagePatchSchema,
});

export const adminCmsBlockRoutes = resourceRoutes({
  noun: 'block',
  path: '/cms/blocks',
  row: AdminCmsBlockSchema,
  page: AdminCmsBlockPageSchema,
  listQuery: AdminCmsBlockListQuerySchema,
  create: AdminCmsBlockCreateSchema,
  patch: AdminCmsBlockPatchSchema,
});

export const adminCmsSectionsGetRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/pages/{id}/sections',
  summary: "A page's sections",
  description: 'The page and its sections in position order.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: {
      description: 'The sections.',
      content: { 'application/json': { schema: AdminCmsSectionsSchema } },
    },
  },
});

export const adminCmsSectionsPutRoute = createRoute({
  ...common,
  method: 'put',
  path: '/cms/pages/{id}/sections',
  summary: "Replace a page's sections",
  description:
    'The whole ordered list, as one new page version. Each section names a block or carries inline content checked like a block; at most two `ink_band` surfaces and exactly one h1 source (`page_header` or `hero_promise`) (rule 5), else 422.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsSectionsPutSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The page and its sections.',
      content: { 'application/json': { schema: AdminCmsSectionsSchema } },
    },
  },
});

export const adminCmsBlockDeleteRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/cms/blocks/{id}',
  summary: 'Delete a block',
  description: 'Only a block no section uses; one in use is 409 `illegal_state`.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsStepSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    204: { description: 'Deleted.' },
  },
});

// The campaign QR export [WEB W40] (P-1177, TRX-951; GAP-MOD15-07, settled by TRX-026).
export const adminCmsPageQrRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/pages/{id}/qr',
  summary: "A campaign page's printable QR code",
  description:
    "An SVG of the QR code for the page's campaign, to print. It encodes `{PUBLIC_SITE_URL}/get?src=qr&campaign={campaign_code}`, so a scan goes through `/get` and is counted as `qr_scan{campaign}` [WEB W40]; the URL is printed under the code. Error correction M, a quiet zone of 4 modules, Ink on Paper [WEB W07]. Any status: a poster is printed before its page publishes. A page with no `campaign_code` is 409 `illegal_state`; a URL longer than 100 characters (the site URL is too long) is 422; no site URL configured is 503. Served as an attachment, `qr-{campaign_code}.svg`, never cached. Not audited: a read of public content.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found', 'illegal_state', 'dependency_unavailable'),
    200: {
      description: 'The QR code.',
      headers: z.object({
        'Cache-Control': z.literal('no-store'),
        'Content-Disposition': z.string().openapi({
          description: 'attachment; filename="qr-{campaign_code}.svg"',
        }),
      }),
      content: { 'image/svg+xml': { schema: z.string() } },
    },
  },
});

/** Every A28 pages, sections and blocks route, for the document and the surface list. */
export const ADMIN_CMS_ROUTES = [
  adminCmsPageRoutes.list,
  adminCmsPageRoutes.create,
  adminCmsPageRoutes.get,
  adminCmsPageRoutes.patch,
  adminCmsSectionsGetRoute,
  adminCmsSectionsPutRoute,
  adminCmsPageQrRoute,
  ...Object.values(adminCmsPageRoutes.steps),
  adminCmsPageRoutes.revisions,
  adminCmsPageRoutes.restore,
  adminCmsBlockRoutes.list,
  adminCmsBlockRoutes.create,
  adminCmsBlockRoutes.get,
  adminCmsBlockRoutes.patch,
  adminCmsBlockDeleteRoute,
  ...Object.values(adminCmsBlockRoutes.steps),
  adminCmsBlockRoutes.revisions,
  adminCmsBlockRoutes.restore,
];

// A29 collections: FAQs, press and the journal (MOD-15-API-06a, P-0854; TRX-628; plan §4.1, rules
// 9, 13, 16). FAQs, press items and journal articles take the content workflow above; a press item
// has no locale, so no native review (GAP-MOD15-06). A coverage item publishes only after a link
// check that found its https link working, no older than `cms.press.link_check_max_age_days`
// (rule 16). Journal categories and authors are plain rows.

export const adminCmsFaqRoutes = resourceRoutes({
  noun: 'FAQ',
  path: '/cms/faqs',
  row: AdminCmsFaqSchema,
  page: AdminCmsFaqPageSchema,
  listQuery: AdminCmsFaqListQuerySchema,
  create: AdminCmsFaqCreateSchema,
  patch: AdminCmsFaqPatchSchema,
});

export const adminCmsPressRoutes = resourceRoutes({
  noun: 'press item',
  path: '/cms/press',
  row: AdminCmsPressSchema,
  page: AdminCmsPressPageSchema,
  listQuery: AdminCmsPressListQuerySchema,
  create: AdminCmsPressCreateSchema,
  patch: AdminCmsPressPatchSchema,
  localised: false,
});

export const adminCmsJournalArticleRoutes = resourceRoutes({
  noun: 'journal article',
  path: '/cms/journal/articles',
  row: AdminCmsJournalArticleSchema,
  page: AdminCmsJournalArticlePageSchema,
  listQuery: AdminCmsJournalArticleListQuerySchema,
  create: AdminCmsJournalArticleCreateSchema,
  patch: AdminCmsJournalArticlePatchSchema,
  publishMayDuplicate: true,
});

export const adminCmsPressLinkCheckRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/press/{id}/link-check',
  summary: "Check a coverage item's link",
  description:
    "Requests the item's https URL from the API (HEAD, then GET without reading the body), only to public addresses, connecting to the address checked, at most 3 redirects each checked again, within 5 s. Stores the status (0: no answer) and the time; the item's version and status do not change. Only a coverage item with a URL (else 409 `illegal_state`). Rule 16.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsStepSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The item, with its `ETag`, and what the check found.',
      content: { 'application/json': { schema: AdminCmsPressLinkCheckSchema } },
    },
  },
});

export const adminCmsJournalCategoryListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/journal/categories',
  summary: 'List journal categories',
  description: 'All of them, in sort order. Categories are seeded; none is created here.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The categories.',
      content: { 'application/json': { schema: AdminCmsJournalCategoryListSchema } },
    },
  },
});

export const adminCmsJournalCategoryPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/cms/journal/categories/{id}',
  summary: 'Edit a journal category',
  description:
    'Its sort and whether it is active. Its name is a copy key and its safety review a migration.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: {
    params: z.object({ id: z.coerce.number().int().min(1).max(32767) }),
    headers: editHeaders,
    body: json(AdminCmsJournalCategoryPatchSchema),
  },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The category, with its new `ETag`.',
      content: { 'application/json': { schema: AdminCmsJournalCategorySchema } },
    },
  },
});

const authorContent = { 'application/json': { schema: AdminCmsAuthorSchema } };

export const adminCmsAuthorListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/authors',
  summary: 'List journal authors',
  description: 'By name, filtered by whether they are active.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { query: AdminCmsAuthorListQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The authors.',
      content: { 'application/json': { schema: AdminCmsAuthorPageSchema } },
    },
  },
});

export const adminCmsAuthorGetRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/authors/{id}',
  summary: 'One journal author',
  description: 'The row, with its `ETag`.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: { description: 'The author.', content: authorContent },
  },
});

export const adminCmsAuthorCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/authors',
  summary: 'Create a journal author',
  description: 'A photo needs its consent reference (rule 6); a missing photo is 422.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminCmsAuthorCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: { description: 'The new author, with its `ETag`.', content: authorContent },
  },
});

export const adminCmsAuthorPatchRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/cms/authors/{id}',
  summary: 'Edit a journal author',
  description: 'A photo needs its consent reference (rule 6).',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsAuthorPatchSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: { description: 'The author, with its new `ETag`.', content: authorContent },
  },
});

const resourceList = (routes: ReturnType<typeof resourceRoutes>) => [
  routes.list,
  routes.create,
  routes.get,
  routes.patch,
  ...Object.values(routes.steps),
  routes.revisions,
  routes.restore,
];

/** Every A29 collections route of MOD-15-API-06a, for the document and the surface list. */
export const ADMIN_CMS_COLLECTION_ROUTES = [
  ...resourceList(adminCmsFaqRoutes),
  ...resourceList(adminCmsPressRoutes),
  adminCmsPressLinkCheckRoute,
  ...resourceList(adminCmsJournalArticleRoutes),
  adminCmsJournalCategoryListRoute,
  adminCmsJournalCategoryPatchRoute,
  adminCmsAuthorListRoute,
  adminCmsAuthorGetRoute,
  adminCmsAuthorCreateRoute,
  adminCmsAuthorPatchRoute,
];

// Stories, careers and investors (MOD-15-API-06b, P-0855; TRX-629; plan §4.1, rules 8, 12 and 17;
// coordinator rulings of 23 Dec 2026). Stories have a locale; jobs and investor documents do not
// (GAP-MOD15-06), so they take no native review. A story's consent is the couple's: an editor
// reads it and can withdraw it, never set it. An investor document with figures publishes only
// after a finance sign-off (`content.finance_signoff`), which any edit clears.

export const adminCmsStoryRoutes = resourceRoutes({
  noun: 'story',
  path: '/cms/stories',
  row: AdminCmsStorySchema,
  page: AdminCmsStoryPageSchema,
  listQuery: AdminCmsStoryListQuerySchema,
  create: AdminCmsStoryCreateSchema,
  patch: AdminCmsStoryPatchSchema,
});

export const adminCmsJobRoutes = resourceRoutes({
  noun: 'job',
  path: '/cms/careers',
  row: AdminCmsJobSchema,
  page: AdminCmsJobPageSchema,
  listQuery: AdminCmsJobListQuerySchema,
  create: AdminCmsJobCreateSchema,
  patch: AdminCmsJobPatchSchema,
  localised: false,
});

export const adminCmsInvestorDocumentRoutes = resourceRoutes({
  noun: 'investor document',
  path: '/cms/investors',
  row: AdminCmsInvestorDocumentSchema,
  page: AdminCmsInvestorDocumentPageSchema,
  listQuery: AdminCmsInvestorDocumentListQuerySchema,
  create: AdminCmsInvestorDocumentCreateSchema,
  patch: AdminCmsInvestorDocumentPatchSchema,
  localised: false,
});

export const adminCmsStoryConsentsRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/stories/{id}/consents',
  summary: "A story's partner confirmations",
  description:
    "Each partner's first name, when they confirmed, the text version they approved and any withdrawal. No email address is ever returned.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'not_found'),
    200: {
      description: 'The confirmations, by partner.',
      content: { 'application/json': { schema: AdminCmsStoryConsentListSchema } },
    },
  },
});

export const adminCmsStoryWithdrawRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/stories/{id}/withdraw',
  summary: "Withdraw a story's consent",
  description:
    'For a couple who asked: the consent is withdrawn for good, and the story is archived, so the website stops serving it, including the publish snapshot of a story edited since (rule 8). Already withdrawn: 409 `illegal_state`.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsStepSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The story, with its new `ETag`.',
      content: { 'application/json': { schema: AdminCmsStorySchema } },
    },
  },
});

export const adminCmsStoryPhotosPromoteRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/stories/{id}/photos',
  summary: "Use a story share's photos in the story",
  description:
    "The only way into a story's `photo_ids` (P-1187, TRX-961). Each upload must be a clean, metadata-stripped JPEG `story_photo` of the share this story was written from (a share whose partners' confirmations belong to no other story; the first promotion links them to this one), with no partner withdrawn and no legal hold; the story must hold the `photos` scope, its consent and its consent reference. Without `third_parties_checked: true` (no one but the couple and no minor shown, GAP-MOD15-39) it is 422 `third_parties_unchecked` before anything is read. Any refusal is 422 on its path, nothing written. Each photo is copied to a new library item (an image, `model_release` under the story's consent reference, not yet processed: publishing waits for `cms.media.process`, 422 `media_unprocessed`). An upload promoted already answers its existing item; one that changes nothing writes nothing. More than 3 photos in all is 422. Audited once as `cms.story.photos_promote`.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { params: id, headers: editHeaders, body: json(AdminCmsStoryPhotosPromoteSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The story, with its new `ETag`, and the promoted items.',
      content: { 'application/json': { schema: AdminCmsStoryPhotosSchema } },
    },
  },
});

export const adminCmsStoryPhotoRemoveRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/cms/stories/{id}/photos/{mediaId}',
  summary: 'Remove a promoted photo from a story',
  description:
    "Before the story was ever published (P-1187, rule f): the photo leaves `photo_ids` and its library item is deleted with its files, so the share's upload can be promoted again. A story published, scheduled or once live is 409 `illegal_state`, as is a photo other content names; a photo not promoted for this story is 404. Audited as `cms.story.photos_unpromote`.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: {
    params: z.object({ id: z.uuid(), mediaId: z.uuid() }),
    headers: editHeaders,
    body: json(AdminCmsStoryPhotoRemoveSchema),
  },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The story, with its new `ETag`.',
      content: { 'application/json': { schema: AdminCmsStorySchema } },
    },
  },
});

export const adminCmsInvestorFinanceSignoffRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/investors/{id}/finance-signoff',
  summary: "Sign off an investor document's figures",
  description:
    'Records the caller as `finance_signoff_by` (rule 17). Only a kind with figures (financials, cap_table, report, deck, dd_pack) that is not archived, else 409 `illegal_state`. The version and status do not change; the next edit clears the sign-off.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.finance_signoff',
  request: { params: id, headers: editHeaders, body: json(AdminCmsStepSchema) },
  responses: {
    ...problemResponses(...EDIT_PROBLEMS),
    200: {
      description: 'The document, with its `ETag`.',
      content: { 'application/json': { schema: AdminCmsInvestorDocumentSchema } },
    },
  },
});

/** Every A29 stories, careers and investors route of MOD-15-API-06b. */
export const ADMIN_CMS_STORY_CAREER_INVESTOR_ROUTES = [
  ...resourceList(adminCmsStoryRoutes),
  adminCmsStoryConsentsRoute,
  adminCmsStoryWithdrawRoute,
  adminCmsStoryPhotosPromoteRoute,
  adminCmsStoryPhotoRemoveRoute,
  ...resourceList(adminCmsJobRoutes),
  ...resourceList(adminCmsInvestorDocumentRoutes),
  adminCmsInvestorFinanceSignoffRoute,
];
