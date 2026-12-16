import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminEffectCreateSchema,
  AdminEffectPatchSchema,
  AdminEffectSchema,
  AdminIndustryCreateSchema,
  AdminIndustryPatchSchema,
  AdminIndustrySchema,
  AdminLanguageCreateSchema,
  AdminLanguagePatchSchema,
  AdminLanguageSchema,
  AdminOptionCreateSchema,
  AdminOptionListQuerySchema,
  AdminOptionPatchSchema,
  AdminOptionSchema,
  AdminOptionSetSchema,
  AdminPromptCreateSchema,
  AdminPromptPatchSchema,
  AdminPromptSchema,
  AdminReportReasonCreateSchema,
  AdminReportReasonPatchSchema,
  AdminReportReasonSchema,
  AdminVibeCreateSchema,
  AdminVibePatchSchema,
  AdminVibeSchema,
  type AdminCatalogueType,
  MemberOptionsPageSchema,
  MemberOptionsQuerySchema,
} from '../schemas/catalogues';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// Catalogues (MOD-02-API-07; plan §4.1, rule 18; GAP-MOD02-16, TRX-130). Admin: every write takes
// an `Idempotency-Key` and a reason (`catalogues.manage` requires one); a PATCH also takes
// `If-Match` with the row's content `ETag`. No DELETE: a row is deactivated (`is_active: false`).

const TAG = ['Admin catalogues'];
const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const PERMISSION_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...PERMISSION_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

const intId = z.object({ id: z.coerce.number().int().min(1).max(32767) });
const keyId = z.object({ id: z.string().min(1).max(40) });

interface CatalogueRouteDef {
  type: AdminCatalogueType;
  noun: string;
  row: z.ZodType;
  create: z.ZodType;
  patch: z.ZodType;
  params: z.ZodObject;
  /** The create goes through approval (202) under this permission. */
  createApproval?: string;
  /** Some PATCH fields go through approval under another permission (see the body schema). */
  patchApproval?: { permission: string; fields: readonly string[] };
  listQuery?: z.ZodObject;
  note?: string;
}

const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: { 'application/json': { schema: AdminApprovalAcceptedSchema } },
  },
};

const catalogueRoutes = (def: CatalogueRouteDef) => {
  const base = `/catalogues/${def.type}`;
  const one = `${base}/{id}`;
  const rowContent = { 'application/json': { schema: def.row } };
  const common = {
    tags: TAG,
    security: ADMIN_SESSION_SECURITY,
    [RATE_LIMIT_POLICY_EXTENSION]: null,
  };
  return {
    list: createRoute({
      ...common,
      method: 'get',
      path: base,
      summary: `List ${def.noun}`,
      description: `Every row, active or not, in the catalogue's own order. Each row carries its content \`etag\`.${def.note ? ` ${def.note}` : ''}`,
      [ADMIN_PERMISSION_EXTENSION]: 'catalogues.manage',
      ...(def.listQuery ? { request: { query: def.listQuery } } : {}),
      responses: {
        ...problemResponses(...PERMISSION_PROBLEMS, 'validation'),
        200: {
          description: `The ${def.noun}.`,
          content: { 'application/json': { schema: z.object({ items: z.array(def.row) }) } },
        },
      },
    }),
    get: createRoute({
      ...common,
      method: 'get',
      path: one,
      summary: `One of the ${def.noun}`,
      description: 'The row, with its content `ETag` in the header and in `etag`.',
      [ADMIN_PERMISSION_EXTENSION]: 'catalogues.manage',
      request: { params: def.params },
      responses: {
        ...problemResponses(...PERMISSION_PROBLEMS, 'validation', 'not_found'),
        200: { description: 'The row.', content: rowContent },
      },
    }),
    create: createRoute({
      ...common,
      method: 'post',
      path: base,
      summary: `Add to the ${def.noun}`,
      description: def.createApproval
        ? `Needs \`${def.createApproval}\` and a second admin's approval: the answer is 202 with the request.`
        : 'Needs `catalogues.manage` and a reason. A key or slug already in use is 409 `duplicate`.',
      [ADMIN_PERMISSION_EXTENSION]: def.createApproval ?? 'catalogues.manage',
      request: { headers: IdempotencyHeadersSchema, body: json(def.create) },
      responses: def.createApproval
        ? { ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'not_found'), ...accepted }
        : {
            ...problemResponses(...WRITE_PROBLEMS, 'duplicate', 'not_found'),
            201: { description: 'The new row, with its `ETag`.', content: rowContent },
          },
    }),
    patch: createRoute({
      ...common,
      method: 'patch',
      path: one,
      summary: `Change one of the ${def.noun}`,
      description:
        'Send the `ETag` you read in `If-Match`: a row changed since is 412. `is_active: false` deactivates the row (it is never deleted, rule 18).' +
        (def.patchApproval
          ? ` The fields ${def.patchApproval.fields.map((f) => `\`${f}\``).join(', ')} are changed only through approval under \`${def.patchApproval.permission}\` (202 with the request); the other fields need \`catalogues.manage\` (200). A body that mixes the two is 422.`
          : ' Needs `catalogues.manage` and a reason.'),
      // The approval fields name their own permission in the description.
      [ADMIN_PERMISSION_EXTENSION]: 'catalogues.manage',
      request: {
        params: def.params,
        headers: IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape),
        body: json(def.patch),
      },
      responses: {
        ...problemResponses(
          ...WRITE_PROBLEMS,
          'not_found',
          'illegal_state',
          'precondition_required',
          'precondition_failed',
        ),
        200: { description: 'The changed row, with its new `ETag`.', content: rowContent },
        ...(def.patchApproval ? accepted : {}),
      },
    }),
  };
};

export const catalogueRouteSet = {
  prompts: catalogueRoutes({
    type: 'prompts',
    noun: 'profile prompts',
    row: AdminPromptSchema,
    create: AdminPromptCreateSchema,
    patch: AdminPromptPatchSchema,
    params: intId,
  }),
  vibes: catalogueRoutes({
    type: 'vibes',
    noun: 'vibe tags',
    row: AdminVibeSchema,
    create: AdminVibeCreateSchema,
    patch: AdminVibePatchSchema,
    params: intId,
  }),
  effects: catalogueRoutes({
    type: 'effects',
    noun: 'message effects',
    row: AdminEffectSchema,
    create: AdminEffectCreateSchema,
    patch: AdminEffectPatchSchema,
    params: keyId,
    note: '`min_role` is never below `CLASSIC` (rule 18).',
  }),
  options: catalogueRoutes({
    type: 'options',
    noun: 'options',
    row: AdminOptionSchema,
    create: AdminOptionCreateSchema,
    patch: AdminOptionPatchSchema,
    params: intId,
    listQuery: AdminOptionListQuerySchema,
    note: 'Filter by `set_key`. Option sets themselves are read-only (`GET /catalogues/option-sets`).',
  }),
  industries: catalogueRoutes({
    type: 'industries',
    noun: 'industries',
    row: AdminIndustrySchema,
    create: AdminIndustryCreateSchema,
    patch: AdminIndustryPatchSchema,
    params: intId,
  }),
  languages: catalogueRoutes({
    type: 'languages',
    noun: 'languages',
    row: AdminLanguageSchema,
    create: AdminLanguageCreateSchema,
    patch: AdminLanguagePatchSchema,
    params: keyId,
    patchApproval: { permission: 'config.markets', fields: ['is_app_locale'] },
    note: 'One resource, also shown under Markets (TRX-027): only a non-app language takes catalogue edits.',
  }),
  'report-reasons': catalogueRoutes({
    type: 'report-reasons',
    noun: 'report reasons',
    row: AdminReportReasonSchema,
    create: AdminReportReasonCreateSchema,
    patch: AdminReportReasonPatchSchema,
    params: keyId,
    createApproval: 'abuse_rules.manage',
    patchApproval: {
      permission: 'abuse_rules.manage',
      fields: ['severity', 'sla_minutes', 'human_within_1h'],
    },
  }),
} as const;

export const adminOptionSetsRoute = createRoute({
  method: 'get',
  path: '/catalogues/option-sets',
  tags: TAG,
  summary: 'Option sets (read-only)',
  description: 'The structure of each choice field, fixed by migration (rule 18).',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'catalogues.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...PERMISSION_PROBLEMS),
    200: {
      description: 'Every option set.',
      content: {
        'application/json': { schema: z.object({ items: z.array(AdminOptionSetSchema) }) },
      },
    },
  },
});

export const memberOptionsRoute = createRoute({
  method: 'get',
  path: '/options/{type}',
  tags: ['Catalogues'],
  summary: 'One catalogue, for a picker',
  description:
    "Active rows only, in the catalogue's fixed order. `type` is `languages`, `industries`, `vibe-tags`, `cities`, `report-reasons`, `message-effects`, or `option-set.<set_key>` (then `set` describes the set). Labels are i18n keys. `q` matches untranslated fields only (names, aliases, slugs, keys); clients filter by translated label themselves. Message effects come with `min_role`: the client shows the ones above the member locked.",
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    params: z.object({ type: z.string().min(1).max(60) }),
    query: MemberOptionsQuerySchema,
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'not_found',
      'dependency_unavailable',
    ),
    200: {
      description: 'One page of the catalogue.',
      content: { 'application/json': { schema: MemberOptionsPageSchema } },
    },
  },
});
