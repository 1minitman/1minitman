import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminConsentReceiptsQuerySchema,
  AdminConsentReceiptsSchema,
  ConsentReceiptCreateSchema,
} from '../schemas/consent-receipts';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Consent receipts (MOD-16-API-06, P-0706; TRX-484; MOD-16 plan §4.1 rows, rule 24; GAP-MOD16-04,
// TRX-021, TRX-026; coordinator rulings of 21 Dec 2026).

/** The public form pipeline's light half (as waitlist/confirm): no form token or minimum time. */
const PIPELINE = [
  'unsupported_media_type',
  'csrf_failed',
  'rate_limited',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'maintenance',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

export const consentReceiptCreateRoute = createRoute({
  method: 'post',
  path: '/consent-receipts',
  tags: ['Website'],
  summary: 'Record a cookie-consent choice (W03)',
  description:
    'Stores the receipt id, the choices, the cookie policy version, GPC and the locale, and nothing else: never an IP or a user agent (rule 24). With GPC (the `gpc` field or the `Sec-GPC: 1` header) marketing is stored off whatever was sent. `policy_version` must be a version a published cookie policy has had (422 `not_allowed` otherwise). A receipt id already recorded answers the same 204 and stores nothing (the first choice stands; a new choice comes with a new id). Kept open during website maintenance (`exempt_forms`).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: {
    body: {
      content: { 'application/json': { schema: ConsentReceiptCreateSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(...PIPELINE, 'validation'),
    204: { description: 'Recorded. `Cache-Control: no-store`.' },
  },
});

export const adminConsentReceiptsRoute = createRoute({
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
  method: 'get',
  path: '/consent-receipts',
  summary: 'The consent receipts (A29 route, A36)',
  description:
    'The website’s cookie-consent log, newest first, filtered by policy version, GPC, locale and time. Pseudonymous: a receipt id, never a person, an IP or a user agent. Not audited (a plain read).',
  request: { query: AdminConsentReceiptsQuerySchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'reauth_required',
      'validation',
      'dependency_unavailable',
    ),
    200: {
      description: 'One page.',
      content: { 'application/json': { schema: AdminConsentReceiptsSchema } },
    },
  },
});
