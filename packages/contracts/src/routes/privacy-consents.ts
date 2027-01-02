import { createRoute } from '@hono/zod-openapi';
import {
  AdminPrivacyConsentsQuerySchema,
  AdminPrivacyConsentsSchema,
  MarketingConsentRequestSchema,
  MarketingConsentSchema,
  MyConsentsQuerySchema,
  MyConsentsSchema,
  SensitiveConsentsRequestSchema,
  SensitiveConsentsSchema,
} from '../schemas/privacy-consents';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import {
  DEFAULT_MEMBER_STATUSES,
  MARKETING_CONSENT_MEMBER_STATUSES,
  memberGuardProblems,
} from './member-guard';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The consent ledger read side and sensitive-data withdrawal (MOD-16-API-02; MOD-16 plan §4.1,
// rules 9 and 10; [ADM A36] Consents; TRX-377). Genotype and faith answers never appear in any
// answer, log or audit row of these routes (coordinator, 15 Dec 2026).

const json = <T>(schema: T) => ({ 'application/json': { schema } });

/** Refusals of the member guard (GAP-MOD03-62) that the catalogue words today. */
const member = {
  tags: ['Member privacy'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const myConsentsRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/consents',
  summary: 'My consent history (LG6)',
  description:
    'The current state per kind (the newest row of each, `v_current_consents`) and one page of ' +
    'the append-only history, newest first (rule 9: every acceptance and withdrawal is its own ' +
    'row). Genotype and faith carry `erase_by` while a withdrawal’s erasure is open.',
  request: { query: MyConsentsQuerySchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems()),
    200: { description: 'The state and one page of history.', content: json(MyConsentsSchema) },
  },
});

export const sensitiveConsentsRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/privacy/sensitive',
  summary: 'Grant or withdraw genotype and faith consent (LG6)',
  description:
    'Rule 10: a withdrawal writes a `withdrawn` consent row and opens a privacy request of kind ' +
    '`erase_sensitive` (`source` `app`, one open request per kind) due ' +
    '`privacy.sla_days.erase_sensitive` days later; `sensitive.erase` erases the answers by then. ' +
    'A grant writes a `granted` row. The row takes the Privacy Policy version served to the ' +
    'member (GAP-MOD16-25). A switch already in the state asked writes nothing. Answers with the ' +
    'state of both kinds.',
  request: {
    body: {
      content: { 'application/json': { schema: SensitiveConsentsRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems()),
    200: { description: 'The state of both kinds.', content: json(SensitiveConsentsSchema) },
  },
});

export const marketingConsentRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/privacy/marketing',
  summary: 'Grant or withdraw the marketing consent (LG6)',
  description:
    'P-1485 (GAP-MOD16-73). `false` withdraws: a `withdrawn` row, for any signed-in member ' +
    '(a suspended, banned or deletion-pending account too); a marketing message not yet sent is ' +
    'then held at delivery (P-1487). `true` grants: a `granted` row, for an active or restricted ' +
    'member only; any other status gets the answer the default member guard gives it. The row ' +
    'takes the Privacy Policy version served to the member and screen `LG6`. A switch already in ' +
    'the state asked writes nothing. Answers with the state.',
  request: {
    body: {
      content: { 'application/json': { schema: MarketingConsentRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(MARKETING_CONSENT_MEMBER_STATUSES),
      // A grant refuses what the default guard refuses.
      ...memberGuardProblems(DEFAULT_MEMBER_STATUSES),
    ),
    200: { description: 'The marketing consent state.', content: json(MarketingConsentSchema) },
  },
});

export const adminPrivacyConsentsRoute = createRoute({
  tags: ['Admin privacy'],
  security: ADMIN_SESSION_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  [ADMIN_PERMISSION_EXTENSION]: 'privacy.requests',
  method: 'get',
  path: '/privacy/consents',
  summary: 'A36 Consents',
  description:
    'Counts of members by their current consent, per kind, version and action (of `kind` when ' +
    'given); with `user_id`, that member’s current state per kind and their history (address and ' +
    'user agent masked). Consent state only: never a genotype or faith answer. `privacy.requests` ' +
    'is global only and asks for a fresh step-up. An unknown member is 404.',
  request: { query: AdminPrivacyConsentsQuerySchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'reauth_required',
      'validation',
      'not_found',
      'dependency_unavailable',
    ),
    200: {
      description: 'Counts, and the member when asked.',
      content: json(AdminPrivacyConsentsSchema),
    },
  },
});
