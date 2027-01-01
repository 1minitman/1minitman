import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminCmsPreviewLinkCreateSchema,
  AdminCmsPreviewLinkSchema,
  AdminCmsPublishRunListQuerySchema,
  AdminCmsPublishRunPageSchema,
  ContentExportQuerySchema,
  ContentExportSchema,
  ContentPreviewParamsSchema,
  ContentPreviewSchema,
} from '../schemas/cms-publishing';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-15-API-07 (P-0856; TRX-630; TRX-021, TRX-023; GAP-MOD15-02, GAP-MOD15-07, GAP-MOD15-12).
// The website build reads its content through a read-only build token, and a preview reads one
// draft through a signed link; neither takes a session, a cookie or a form token. Both answer
// `Cache-Control: no-store`; a preview also `X-Robots-Tag: noindex`.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });

export const publicContentExportRoute = createRoute({
  method: 'get',
  path: '/content/export',
  tags: ['Website'],
  summary: "The website build's content for one locale (build token)",
  description:
    'Every live item of the locale at its published snapshot (an item being edited stays live at what was published; a draft, an archived item, an investor document or a withdrawn story never appears), with the reference data the pages need: site settings, unexpired redirects, countries, active categories and authors, and ready public media. Items without a locale (jobs, press) come with every locale. Public fields only, pinned per entity by the database (migration 0253); a page carries its `sections` from its snapshot (TRX-023). Sent with `Authorization: Bearer <build token>`: a missing or wrong token is 401 `unauthenticated`; 503 `dependency_unavailable` while no build token is set. `ETag` over the body; `Cache-Control: no-store`.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: ContentExportQuerySchema },
  responses: {
    ...problemResponses('unauthenticated', 'validation', 'dependency_unavailable'),
    200: {
      description: 'The content, in a stable order.',
      content: { 'application/json': { schema: ContentExportSchema } },
    },
  },
});

export const publicContentPreviewRoute = createRoute({
  method: 'get',
  path: '/preview/{token}',
  tags: ['Website'],
  summary: "A preview link's draft",
  description:
    "One item's working copy for a signed preview link (`POST /admin/v1/cms/preview-links`): the same public fields as the export; a page with its current sections and the blocks they use. A link is stateless and cannot be revoked; it lasts `cms.preview_link_days` days. A token that is malformed, wrongly signed or expired, or whose item is archived, withdrawn or gone, is 404 `not_found`, the same answer whichever it was. `Cache-Control: no-store`, `X-Robots-Tag: noindex`.",
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: ContentPreviewParamsSchema },
  responses: {
    ...problemResponses('not_found', 'dependency_unavailable'),
    200: {
      description: 'The draft.',
      content: { 'application/json': { schema: ContentPreviewSchema } },
    },
  },
});

const common = {
  tags: ['Admin CMS'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const WRITE_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

export const adminCmsPreviewLinkCreateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cms/preview-links',
  summary: 'Create a preview link',
  description:
    "A signed link to one item's working copy, for `cms.preview_link_days` days (7). Stateless: it cannot be revoked before it expires; the draft it shows is the item's at the time it is opened. `url` is the preview project's page for the link (TRX-1217), absent while `CMS_PREVIEW_ORIGIN` is not set. Only an item of the export's types that exists in that locale and is not archived (else 404); never an investor document. Audited `cms.preview_link.create`.",
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminCmsPreviewLinkCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS),
    201: {
      description: 'The link.',
      content: { 'application/json': { schema: AdminCmsPreviewLinkSchema } },
    },
  },
});

export const adminCmsPublishRunListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/cms/publish-runs',
  summary: 'List publish runs',
  description:
    'The `site.publish` runs, newest queued first, with their steps, error and times (GAP-MOD15-07). `deployer` says whether the site deployer is configured; while it is not (until MOD-15-OPS-01), queued runs wait and `notice` says so.',
  [ADMIN_PERMISSION_EXTENSION]: 'content.manage',
  request: { query: AdminCmsPublishRunListQuerySchema },
  responses: {
    ...problemResponses(...ADMIN_SESSION_PROBLEMS, 'permission', 'validation'),
    200: {
      description: 'A page of runs.',
      content: { 'application/json': { schema: AdminCmsPublishRunPageSchema } },
    },
  },
});

/** The admin routes of MOD-15-API-07, for the document and the surface list. */
export const ADMIN_CMS_PUBLISHING_ROUTES = [
  adminCmsPreviewLinkCreateRoute,
  adminCmsPublishRunListRoute,
];
