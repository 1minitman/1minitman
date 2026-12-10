import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import { IdempotencyHeadersSchema, IfMatchHeadersSchema } from '../schemas/headers';
import { CursorQuerySchema } from '../schemas/pagination';
import {
  AdminCityCreateSchema,
  AdminCityPageSchema,
  AdminCityPatchSchema,
  AdminCityQuerySchema,
  AdminCitySchema,
  AdminCountryCreateSchema,
  AdminCountryPageSchema,
  AdminCountryPatchSchema,
  AdminCountrySchema,
  AdminJobPageSchema,
  AdminJobRunBodySchema,
  AdminJobRunPageSchema,
  AdminJobRunRequestSchema,
  AdminMarketAcceptedSchema,
  AdminMarketLanguageListSchema,
  AdminMarketLanguagePatchSchema,
  AdminRateLimitPageSchema,
  AdminRateLimitPatchSchema,
  AdminRateLimitSchema,
  AdminVendorPageSchema,
  AdminVendorPatchSchema,
  AdminVendorRotateSchema,
  AdminVendorSchema,
  AdminWebhookHealthSchema,
  VENDORS,
} from '../schemas/platform-admin';
import { AdminLanguageSchema } from '../schemas/catalogues';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Platform admin (MOD-02-API-06; plan §4.1, rules 15–17, 23; GAP-MOD02-24 to GAP-MOD02-29,
// TRX-136). Rate limits, markets and vendors change through approval in every environment (202);
// in production the database also refuses an unapproved write (rule 5). Jobs are run and retried
// by the worker on a request row (GAP-MOD02-24), so those answers are 202 too.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });
const body = <T>(schema: T) => ({ 'application/json': { schema } });
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;
const WRITE_PROBLEMS = [
  ...READ_PROBLEMS,
  'validation',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const IF_MATCH_PROBLEMS = ['precondition_required', 'precondition_failed'] as const;
const accepted = {
  202: {
    description: 'Sent for approval; nothing has changed yet.',
    content: body(AdminApprovalAcceptedSchema),
  },
};
const marketAccepted = {
  202: {
    description: 'Sent for approval, with any rule-23 warning; nothing has changed yet.',
    content: body(AdminMarketAcceptedSchema),
  },
};
const common = (tag: string, permission: string) => ({
  tags: [tag],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const writeHeaders = IdempotencyHeadersSchema;
const writeIfMatchHeaders = IdempotencyHeadersSchema.extend(IfMatchHeadersSchema.shape);

// ---- Rate limits -----------------------------------------------------------------------------

const RATE_LIMITS = 'Admin platform: rate limits';
const policyKey = z.object({ key: z.string().min(2).max(80) });

export const adminRateLimitListRoute = createRoute({
  ...common(RATE_LIMITS, 'security.rate_limits'),
  method: 'get',
  path: '/security/rate-limits',
  summary: 'Rate-limit policies',
  description: 'Every policy by key: the source the API enforces (TRX-037).',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of policies.', content: body(AdminRateLimitPageSchema) },
  },
});

export const adminRateLimitGetRoute = createRoute({
  ...common(RATE_LIMITS, 'security.rate_limits'),
  method: 'get',
  path: '/security/rate-limits/{key}',
  summary: 'One rate-limit policy',
  description: 'The policy, with its `ETag` (its `updated_at`) for `If-Match`.',
  request: { params: policyKey },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The policy.', content: body(AdminRateLimitSchema) },
  },
});

export const adminRateLimitPatchRoute = createRoute({
  ...common(RATE_LIMITS, 'security.rate_limits'),
  method: 'patch',
  path: '/security/rate-limits/{key}',
  summary: 'Change a rate-limit policy',
  description:
    'Limit, window, lockout or the switch (GAP-MOD02-26), sent for approval. Once approved, every ' +
    'API instance reloads its policies without a deploy (rule 15).',
  request: {
    params: policyKey,
    headers: writeIfMatchHeaders,
    body: json(AdminRateLimitPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found'),
    ...accepted,
  },
});

// ---- Markets ---------------------------------------------------------------------------------

const MARKETS = 'Admin platform: markets';
const countryParam = z.object({ iso2: z.string().regex(/^[A-Z]{2}$/) });
const cityParam = z.object({ id: z.coerce.number().int().positive() });

export const adminCountryListRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/countries',
  summary: 'Countries',
  description: 'Every country by ISO code: dial code, emergency number and market defaults.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of countries.', content: body(AdminCountryPageSchema) },
  },
});

export const adminCountryGetRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/countries/{iso2}',
  summary: 'One country',
  description: 'The country, with its `ETag` for `If-Match`.',
  request: { params: countryParam },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The country.', content: body(AdminCountrySchema) },
  },
});

export const adminCountryCreateRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'post',
  path: '/config/markets/countries',
  summary: 'Add a country',
  description: 'Sent for approval; the ISO code never changes afterwards.',
  request: { headers: writeHeaders, body: json(AdminCountryCreateSchema) },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'duplicate'), ...accepted },
});

export const adminCountryPatchRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'patch',
  path: '/config/markets/countries/{iso2}',
  summary: 'Change a country',
  description:
    'Sent for approval. `verify_emergency_number` records who asked and when it ran; a new ' +
    'emergency number clears the old verification (GAP-MOD02-29).',
  request: {
    params: countryParam,
    headers: writeIfMatchHeaders,
    body: json(AdminCountryPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found'),
    ...accepted,
  },
});

export const adminCityListRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/cities',
  summary: 'Cities',
  description: 'Cities by country and name, filtered by country or market status.',
  request: { query: AdminCityQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of cities.', content: body(AdminCityPageSchema) },
  },
});

export const adminCityGetRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/cities/{id}',
  summary: 'One city',
  description: 'The city, with its `ETag` for `If-Match`.',
  request: { params: cityParam },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The city.', content: body(AdminCitySchema) },
  },
});

export const adminCityCreateRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'post',
  path: '/config/markets/cities',
  summary: 'Add a city',
  description:
    'Sent for approval. A city opened as `live` or `beta` in a country without a verified ' +
    'emergency number carries a warning (rule 23).',
  request: { headers: writeHeaders, body: json(AdminCityCreateSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'duplicate'),
    ...marketAccepted,
  },
});

export const adminCityPatchRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'patch',
  path: '/config/markets/cities/{id}',
  summary: 'Change a city',
  description:
    'Sent for approval. Moving a city to `live` or `beta` warns when its country has no ' +
    'verified emergency number (rule 23).',
  request: { params: cityParam, headers: writeIfMatchHeaders, body: json(AdminCityPatchSchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found', 'duplicate'),
    ...marketAccepted,
  },
});

const languageParam = z.object({ code: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/) });

export const adminMarketLanguageListRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/languages',
  summary: 'Languages',
  description:
    'Every language, most popular first: the same rows as `/catalogues/languages` (TRX-027). ' +
    'Markets decide which are app locales.',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'Every language.', content: body(AdminMarketLanguageListSchema) },
  },
});

export const adminMarketLanguageGetRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'get',
  path: '/config/markets/languages/{code}',
  summary: 'One language',
  description: 'The language, with its content `ETag` for `If-Match`.',
  request: { params: languageParam },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The language.', content: body(AdminLanguageSchema) },
  },
});

export const adminMarketLanguagePatchRoute = createRoute({
  ...common(MARKETS, 'config.markets'),
  method: 'patch',
  path: '/config/markets/languages/{code}',
  summary: 'Make a language an app locale, or stop',
  description:
    'Sent for approval (`language.app_locale.update`). Only `en`, `pcm` and `fr` can be app ' +
    'locales, English is never turned off, and an inactive language is refused (rule 22, ' +
    'DEC-011). There is no create here: a new language is added in the catalogue (TRX-027).',
  request: {
    params: languageParam,
    headers: writeIfMatchHeaders,
    body: json(AdminMarketLanguagePatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found', 'illegal_state'),
    ...accepted,
  },
});

// ---- Vendors ---------------------------------------------------------------------------------

const VENDOR_TAG = 'Admin platform: vendors';
const vendorParam = z.object({ vendor: z.enum(VENDORS) });

export const adminVendorListRoute = createRoute({
  ...common(VENDOR_TAG, 'config.vendors'),
  method: 'get',
  path: '/config/vendors',
  summary: 'Vendors',
  description:
    'One card per vendor: settings, secret metadata and probe health. Never a secret value or ' +
    'its location (rule 16, GAP-MOD02-27).',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of vendors.', content: body(AdminVendorPageSchema) },
  },
});

export const adminVendorGetRoute = createRoute({
  ...common(VENDOR_TAG, 'config.vendors'),
  method: 'get',
  path: '/config/vendors/{vendor}',
  summary: 'One vendor',
  description: 'The vendor card, with its `ETag` for `If-Match`.',
  request: { params: vendorParam },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'The vendor.', content: body(AdminVendorSchema) },
  },
});

export const adminVendorPatchRoute = createRoute({
  ...common(VENDOR_TAG, 'config.vendors'),
  method: 'patch',
  path: '/config/vendors/{vendor}',
  summary: 'Change vendor settings',
  description:
    'Non-secret settings (the whole object) and the webhook URL, sent for approval. A secret-like ' +
    'key at any depth is refused (rule 16).',
  request: {
    params: vendorParam,
    headers: writeIfMatchHeaders,
    body: json(AdminVendorPatchSchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, ...IF_MATCH_PROBLEMS, 'not_found'),
    ...accepted,
  },
});

export const adminVendorRotateRoute = createRoute({
  ...common(VENDOR_TAG, 'config.vendors'),
  method: 'post',
  path: '/config/vendors/{vendor}/rotate-secret',
  summary: 'Ask for a secret rotation',
  description:
    'Files the request for approval. Approved, it marks the secret due and tells the super ' +
    'admins; the rotation itself happens outside the API (GAP-MOD02-25). No secret is sent or ' +
    'returned.',
  request: { params: vendorParam, headers: writeHeaders, body: json(AdminVendorRotateSchema) },
  responses: { ...problemResponses(...WRITE_PROBLEMS, 'not_found'), ...accepted },
});

// ---- Webhook health --------------------------------------------------------------------------

export const adminWebhookHealthRoute = createRoute({
  ...common('Admin platform: webhooks', 'network.read'),
  method: 'get',
  path: '/config/webhooks/health',
  summary: 'Webhook health',
  description:
    'Per provider over the last 24 hours: received, processed and failed; the oldest event still ' +
    'waiting; the last signature failure.',
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: { description: 'Every provider.', content: body(AdminWebhookHealthSchema) },
  },
});

// ---- Jobs ------------------------------------------------------------------------------------

const JOBS = 'Admin platform: jobs';
const jobParam = z.object({ name: z.string().regex(/^[a-z_]+(\.[a-z_]+)+$/) });
const requestAccepted = {
  202: {
    description: 'Filed; the worker carries it out and records the outcome.',
    content: body(AdminJobRunRequestSchema),
  },
};

export const adminJobListRoute = createRoute({
  ...common(JOBS, 'jobs.read'),
  method: 'get',
  path: '/jobs',
  summary: 'Jobs',
  description:
    'The job catalogue by name, with the last run, counts by state over 24 hours and any ' +
    'request still waiting.',
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: { description: 'One page of jobs.', content: body(AdminJobPageSchema) },
  },
});

export const adminJobRunsRoute = createRoute({
  ...common(JOBS, 'jobs.read'),
  method: 'get',
  path: '/jobs/{name}/runs',
  summary: 'Runs of one job',
  description: 'Newest first, as long as the queue keeps them.',
  request: { params: jobParam, query: CursorQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation', 'not_found', 'dependency_unavailable'),
    200: { description: 'One page of runs.', content: body(AdminJobRunPageSchema) },
  },
});

export const adminJobRunRoute = createRoute({
  ...common(JOBS, 'jobs.run'),
  method: 'post',
  path: '/jobs/{name}/run',
  summary: 'Run a job now',
  description:
    'Refused for a job that is not `run_now_allowed`, is destructive or is off (rule 17), and ' +
    'while a run request for it still waits.',
  request: { params: jobParam, headers: writeHeaders, body: json(AdminJobRunBodySchema) },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state', 'duplicate'),
    ...requestAccepted,
  },
});

export const adminJobRetryRoute = createRoute({
  ...common(JOBS, 'jobs.run'),
  method: 'post',
  path: '/jobs/runs/{id}/retry',
  summary: 'Retry a failed run',
  description:
    'Only a failed run of a job that may run on demand (rule 17), once at a time; the worker ' +
    'retries it in the queue.',
  request: {
    params: z.object({ id: z.uuid() }),
    headers: writeHeaders,
    body: json(AdminJobRunBodySchema),
  },
  responses: {
    ...problemResponses(...WRITE_PROBLEMS, 'not_found', 'illegal_state', 'duplicate'),
    ...requestAccepted,
  },
});
