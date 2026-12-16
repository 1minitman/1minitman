import { createRoute } from '@hono/zod-openapi';
import {
  AnswersPutSchema,
  AnswersSchema,
  DiscoveryCountSchema,
  PreferencesSchema,
} from '../schemas/member-preferences';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// MOD-04-API-02 (P-0385; MOD-04 plan §4.1, §4.3 rules 4–5; TRX-068, TRX-202, GAP-MOD04-09).
// `GET /v1/discovery/count` is MOD-07's group; this is its first version (ruling R4).

const json = <T>(schema: T) => ({ 'application/json': { schema } });

export const answersPutRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'put',
  path: '/me/answers',
  summary: 'Save option answers',
  description:
    'P1, P2, P4 and GD2: replaces the named option sets. Faith and genotype need their consent ' +
    '(403 `consent_missing`); a premium-only set needs a verified member (403 `entitlement`), and ' +
    'is used only while `profile.premium_sections` is held (TRX-068). Profile strength is ' +
    'recomputed in the same transaction (TRX-069).',
  request: { body: { content: json(AnswersPutSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'entitlement',
      'consent_missing',
      'not_found',
    ),
    200: { description: 'The member’s own answers.', content: json(AnswersSchema) },
  },
});

export const preferencesPutRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'put',
  path: '/me/preferences',
  summary: 'Save partner preferences',
  description:
    'P3: replaces the whole preferences document. Deal-breakers (Premium) and international ' +
    '(Gold) are accepted from a verified member and used only while the entitlement is held ' +
    '(TRX-068); an unverified member setting either gets 403 `entitlement`.',
  request: { body: { content: json(PreferencesSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'entitlement',
    ),
    200: { description: 'The preferences as saved.', content: json(PreferencesSchema) },
  },
});

export const discoveryCountRoute = createRoute({
  tags: ['Discovery'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/discovery/count',
  summary: 'Count the pool for the saved preferences',
  description:
    'P3’s pool meter: how many members the saved preferences match (TRX-202). Exact up to 999; ' +
    'beyond, `{count: 999, more: true}` (GAP-MOD04-09). A member with no saved preferences is ' +
    'counted with the defaults.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable'),
    200: { description: 'The count.', content: json(DiscoveryCountSchema) },
  },
});
