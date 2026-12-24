import { createRoute } from '@hono/zod-openapi';
import {
  AnswersPutSchema,
  AnswersSchema,
  DiscoveryCountSchema,
  PreferenceSetsSchema,
  PreferencesSchema,
  ProfileSetsSchema,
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

export const preferencesGetRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/me/preferences',
  summary: 'Read partner preferences',
  description:
    'P3 and D1·F (GAP-MOD07-44): the document `PUT /v1/me/preferences` accepts and answers, as ' +
    'saved, or the defaults when nothing is saved yet.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable'),
    200: { description: 'The preferences as saved.', content: json(PreferencesSchema) },
  },
});

/** Both counts: the answer's shape and the floor (GAP-MOD04-09, GAP-MOD07-44). */
const COUNT_RULES =
  'From 5 to 999 rounded down to a multiple of 5; beyond, `{count: 999, more: true}` ' +
  '(GAP-MOD04-09). A pool of 1 to 4 is `{count: 0, few: true}`, never its size (the privacy ' +
  'floor, GAP-MOD07-44); 0 is a real zero. 30 a minute per member across both counts ' +
  '(`discovery.count`).';

export const discoveryCountRoute = createRoute({
  tags: ['Discovery'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: 'discovery.count',
  method: 'get',
  path: '/discovery/count',
  summary: 'Count the pool for the saved preferences',
  description:
    'P3’s pool meter: how many members the saved preferences match (TRX-202). A member with no ' +
    `saved preferences is counted with the defaults. ${COUNT_RULES}`,
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable', 'rate_limited'),
    200: { description: 'The count.', content: json(DiscoveryCountSchema) },
  },
});

export const discoveryDraftCountRoute = createRoute({
  tags: ['Discovery'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: 'discovery.count',
  method: 'post',
  path: '/discovery/count',
  summary: 'Count the pool for a draft filter set',
  description:
    'D1·F’s "Show N specs" (GAP-MOD07-44): the same count as `GET`, for a preferences document ' +
    'not yet saved, sent in the body so its option sets never sit in a URL. The draft is checked ' +
    'as `PUT /v1/me/preferences` checks it (422 `validation`) and nothing is saved. A draft is ' +
    'counted before deal-breakers: when it names any, the answer carries ' +
    '`dealbreakers_applied: false` (GAP-MOD07-45). International counts only while ' +
    '`discovery.international` is held, as for the saved count; it is ignored otherwise, never ' +
    `refused. A read: no \`Idempotency-Key\`. ${COUNT_RULES}`,
  request: { body: { content: json(PreferencesSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'rate_limited',
    ),
    200: { description: 'The count.', content: json(DiscoveryCountSchema) },
  },
});

export const preferenceSetsRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/me/preference-sets',
  summary: 'The preference sections P3 asks about',
  description:
    'P3 (GAP-MOD04-49, P-0779): the option sets with `in_preferences`, in the catalogue’s ' +
    'order, for "open to" and the deal-breaker switches; read each set’s options with ' +
    '`GET /v1/options/option-set.<key>`. A set that needs a consent (faith, genotype) is listed ' +
    'only while the member’s latest record of that consent is a grant (rule 4).',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable'),
    200: { description: 'The sections.', content: json(PreferenceSetsSchema) },
  },
});

// P-0925 (TRX-700, GAP-MOD04-53): the profile sections P1, P2 and P4 ask about, and the member's
// saved answers read back.
export const profileSetsRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/me/profile-sets',
  summary: 'The profile sections the member may answer',
  description:
    'P1, P2 and P4 (GAP-MOD04-53, P-0925): the option sets with `in_profile`, in the catalogue’s ' +
    'order; read each set’s options with `GET /v1/options/option-set.<key>`. A set that needs a ' +
    'consent (faith, genotype) is listed only while the member’s latest record of that consent is ' +
    'a grant (rule 4). A premium-only set is listed with its flag; saving it needs a verified ' +
    'member (`PUT /v1/me/answers`, 403 `entitlement`).',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable'),
    200: { description: 'The sections.', content: json(ProfileSetsSchema) },
  },
});

export const answersGetRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/me/answers',
  summary: 'Read the member’s saved answers',
  description:
    'GAP-MOD04-53 (P-0925): what `PUT /v1/me/answers` answers, read only: every set the member ' +
    'has answered and the stored profile strength (nothing is recomputed). A consent-gated set ' +
    '(faith, genotype) is left out while the member’s latest record of its consent is a ' +
    'withdrawal; its rows are erased within 30 days (`sensitive.erase`, LG6).',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable'),
    200: { description: 'The member’s own answers.', content: json(AnswersSchema) },
  },
});
