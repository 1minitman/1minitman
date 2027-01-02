import { createRoute } from '@hono/zod-openapi';
import {
  ConsentRequestSchema,
  ConsentResponseSchema,
  LegalDocumentSchema,
  LegalParamsSchema,
  LegalQuerySchema,
  LocationRequestSchema,
  LocationResponseSchema,
  NicknameRequestSchema,
} from '../schemas/member-setup';
import {
  MEMBER_TOKEN_SECURITY,
  NO_AUTH,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// MOD-03-API-03c (MOD-03 plan §4.1, TRX-160). The member calls take the onboarding session's
// token as well as an active member's; the routes check `users.status` (GAP-MOD03-49, -54).

export const nicknameRoute = createRoute({
  method: 'put',
  path: '/me/nickname',
  tags: ['Member setup'],
  summary: 'Set the nickname',
  description:
    'E4, G2, AP2. Free during sign-up; afterwards once per `nickname.change_cooldown_days` ' +
    '(409 `cooldown` with `until`). Old nicknames are held for `nickname.hold_days`; a name ' +
    'another member holds is 409 `nickname_unavailable`.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: { content: { 'application/json': { schema: NicknameRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'cooldown',
      'nickname_unavailable',
      'illegal_state',
      'dependency_unavailable',
    ),
    204: { description: 'Saved.' },
  },
});

export const locationRoute = createRoute({
  method: 'put',
  path: '/me/location',
  tags: ['Member setup'],
  summary: 'Set the location',
  description:
    'C6 and OB3. During sign-up the city decides (GAP-MOD03-57): live saves; beta needs an ' +
    'invite (403 `invite_required`); waitlist, a city in no market, or no city within 50 km is ' +
    '403 `market_waitlist` and nothing is saved. An active member’s move is always saved. ' +
    '20 saves an hour per member (`member.location`; 429 `rate_limited`).',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: 'member.location',
  request: {
    body: { content: { 'application/json': { schema: LocationRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'invite_required',
      'market_waitlist',
      'illegal_state',
      'dependency_unavailable',
      'rate_limited',
    ),
    200: {
      description: 'Saved.',
      content: { 'application/json': { schema: LocationResponseSchema } },
    },
  },
});

export const consentRoute = createRoute({
  method: 'post',
  path: '/consents',
  tags: ['Member setup'],
  summary: 'Record a consent',
  description:
    'C5 and C6. Append-only. During sign-up the C5 kinds need step 9 and `location` step 10; ' +
    'the fourth C5 consent granted moves the account to step 10. A document consent accepts the ' +
    'version in effect and, during its re-accept window, the published version members are asked ' +
    'to accept (MOD-16-API-01b); any other version is 422 `version_not_current`. `biometric` ' +
    '(B3, B5; P-1492) takes the biometric notice in effect only, and is 409 `illegal_state` ' +
    'while the account is still signing up.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: { content: { 'application/json': { schema: ConsentRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'version_not_current',
      'illegal_state',
      'dependency_unavailable',
    ),
    201: {
      description: 'Recorded.',
      content: { 'application/json': { schema: ConsentResponseSchema } },
    },
  },
});

export const legalDocumentRoute = createRoute({
  method: 'get',
  path: '/legal/{kind}',
  tags: ['Member setup'],
  summary: 'Read a legal document',
  description:
    'C5 and A5. The current version in the locale asked, else English (GAP-MOD03-60). Outside ' +
    'production the latest draft stands in while nothing is published. With `version`, that ' +
    'published version instead, in effect or not (GAP-MOD16-03, TRX-021; MOD-16-API-01); an ' +
    'unknown or unpublished version is 404.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: LegalParamsSchema, query: LegalQuerySchema },
  responses: {
    ...problemResponses('validation', 'not_found', 'dependency_unavailable'),
    200: {
      description: 'The document.',
      content: { 'application/json': { schema: LegalDocumentSchema } },
    },
  },
});
