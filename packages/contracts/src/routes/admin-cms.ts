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
        ...problemResponses(...EDIT_PROBLEMS),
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
      'native-review': step('native-review'),
    },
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

/** Every A28 pages, sections and blocks route, for the document and the surface list. */
export const ADMIN_CMS_ROUTES = [
  adminCmsPageRoutes.list,
  adminCmsPageRoutes.create,
  adminCmsPageRoutes.get,
  adminCmsPageRoutes.patch,
  adminCmsSectionsGetRoute,
  adminCmsSectionsPutRoute,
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
