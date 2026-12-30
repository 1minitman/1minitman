import { createRoute, z } from '@hono/zod-openapi';
import {
  AdminI18nListQuerySchema,
  AdminI18nPageSchema,
  AdminI18nPendingSchema,
  AdminI18nPublishResultSchema,
  AdminI18nPublishSchema,
  AdminI18nReviewSchema,
  AdminI18nSaveSchema,
  AdminI18nStringParamsSchema,
  AdminI18nStringSchema,
  I18nCatalogueSchema,
  I18nLocaleParamsSchema,
} from '../schemas/i18n';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { ETagSchema } from '../schemas/primitives';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Translations (MOD-02-API-08, [ADM A25]; TRX-036, TRX-082, TRX-129). Admin routes need
// `i18n.manage` (a reason on every write, no approval); the two catalogue reads are open.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });

const PERMISSION_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...PERMISSION_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const;

const CatalogueHeadersSchema = z.object({ 'if-none-match': z.string().optional() });

/** `GET /v1/i18n/{locale}` and `GET /public/v1/i18n/{locale}` differ only in their surface. */
const catalogueRoute = (audience: string) =>
  createRoute({
    method: 'get',
    path: '/i18n/{locale}',
    tags: ['Translations'],
    summary: 'The published strings of a locale',
    description:
      `For ${audience}. The newest publish's snapshot, byte for byte (TRX-082): an edit in A25 ` +
      'changes nothing here until it is reviewed and published. `ETag` names the version; send ' +
      'it back as `If-None-Match` for a 304. Overlay the strings on the bundled catalogue; a key ' +
      'missing here falls back to the bundle, then to English (rule 20). 503 when the snapshot ' +
      'cannot be read or does not match its recorded SHA-256.',
    security: NO_AUTH,
    [RATE_LIMIT_POLICY_EXTENSION]: null,
    request: { params: I18nLocaleParamsSchema, headers: CatalogueHeadersSchema },
    responses: {
      ...problemResponses('validation', 'dependency_unavailable'),
      200: {
        description: 'The catalogue.',
        headers: z.object({ ETag: ETagSchema }),
        content: { 'application/json': { schema: I18nCatalogueSchema } },
      },
      304: { description: 'Unchanged since the `If-None-Match` version.' },
    },
  });

export const memberI18nCatalogueRoute = catalogueRoute('the app (no sign-in needed)');
export const publicI18nCatalogueRoute = catalogueRoute('the website and the billing web app');

const adminBase = {
  tags: ['Translations'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'i18n.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminI18nListRoute = createRoute({
  ...adminBase,
  method: 'get',
  path: '/i18n',
  summary: 'Search the translation catalogue',
  description:
    'Rows by key, then locale. `key_prefix` filters by the surface that uses a string (rule 21); ' +
    '`key` is one key exactly (never a longer key that starts the same); sending both is 422. ' +
    '`missing` lists the English rows with no row yet in that locale. Pages of 25, 50 or 100.',
  request: { query: AdminI18nListQuerySchema },
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS, 'validation'),
    200: {
      description: 'One page of rows.',
      content: { 'application/json': { schema: AdminI18nPageSchema } },
    },
  },
});

export const adminI18nSaveRoute = createRoute({
  ...adminBase,
  method: 'put',
  path: '/i18n/{key}/{locale}',
  summary: 'Save a translation',
  description:
    'Creates the row or replaces its value; the row becomes `draft` and the caller its last ' +
    'editor, so someone else reviews it (rule 19). An ICU syntax error (with line and column), ' +
    'a value over `max_length`, or a translation of the brand name or slogan (rule 22) is a 422 ' +
    'on `value`. Live text changes only at the next publish. Before a locale has been published ' +
    'once, a `published` row cannot be edited: its catalogue is still those rows, so the key ' +
    'would disappear (409 `illegal_state`, `cause: publish_first`).',
  request: {
    params: AdminI18nStringParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminI18nSaveSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state'),
    200: {
      description: 'The saved row.',
      content: { 'application/json': { schema: AdminI18nStringSchema } },
    },
  },
});

export const adminI18nReviewRoute = createRoute({
  ...adminBase,
  method: 'post',
  path: '/i18n/{key}/{locale}/review',
  summary: 'Mark a translation reviewed',
  description:
    'Only a `draft` or `machine` row (409 `illegal_state`, `cause: not_reviewable`), and never ' +
    "by the row's last editor (409 `illegal_state`, `cause: own_edit`; rule 19). The row " +
    'becomes `reviewed` and is included in the next publish.',
  request: {
    params: AdminI18nStringParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: json(AdminI18nReviewSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state'),
    200: {
      description: 'The reviewed row.',
      content: { 'application/json': { schema: AdminI18nStringSchema } },
    },
  },
});

export const adminI18nPendingRoute = createRoute({
  ...adminBase,
  method: 'get',
  path: '/i18n/pending',
  summary: 'What a publish would change, per locale',
  description:
    'P-1273 (TRX-1047): for each locale, the number of keys a publish would change now, as the ' +
    'publish itself counts them: `reviewed` rows applied, `published` rows the live snapshot ' +
    'lacks (every one before the first publish, as after a fresh import) and retired keys ' +
    'dropped. 0 means a publish would be refused as `nothing_to_publish`; null means the live ' +
    "snapshot cannot be read. The console offers a locale's publish when its count is above 0.",
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS),
    200: {
      description: 'The counts.',
      content: { 'application/json': { schema: AdminI18nPendingSchema } },
    },
  },
});

export const adminI18nPublishRoute = createRoute({
  ...adminBase,
  method: 'post',
  path: '/i18n/publish',
  summary: 'Publish a locale',
  description:
    "The next version of the locale's snapshot: the previous one with every `reviewed` row " +
    'applied, and any `published` row it lacks (an import), less any key with no row left in the ' +
    'locale (retired by a migration; more than 50 at once needs `allow_mass_drop`, else a 409 ' +
    '`illegal_state` with `cause: mass_drop`). Those rows become `published`; the ' +
    'snapshot is written, then recorded in `i18n_publishes` (TRX-082). Nothing to apply is a 409 ' +
    '`illegal_state` (`cause: nothing_to_publish`); 503 when the snapshot cannot be written, ' +
    'or where no durable snapshot store exists yet (GAP-MOD02-17): nothing is recorded.',
  request: { headers: IdempotencyHeadersSchema, body: json(AdminI18nPublishSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'illegal_state', 'dependency_unavailable'),
    200: {
      description: 'The version made live.',
      content: { 'application/json': { schema: AdminI18nPublishResultSchema } },
    },
  },
});
