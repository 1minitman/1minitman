import { createRoute } from '@hono/zod-openapi';
import { PendingActionSummarySchema } from '../schemas/pending-actions';
import {
  InternationalPutSchema,
  InternationalSchema,
  LapseChoicesPutSchema,
  LapseChoicesSchema,
  LapseChoicesViewSchema,
  SafetyBriefingAckPutSchema,
  SafetyBriefingAckSchema,
  PendingActionPostSchema,
  UpgradeQuerySchema,
  UpgradeViewSchema,
} from '../schemas/member-plan-choices';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// MOD-10-API-07 (P-0514; TRX-301; MOD-10 plan §4.1, §4.3 rules 10, 11 and 21). None of these writes
// changes access: the lapse itself is billing.grace's (MOD-10-WRK-01), through the entitlement
// service. No rate-limit policy is named for them yet (GAP-MOD10-09, owner item).

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const member = {
  tags: ['Member billing'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const lapseChoicesPutRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/lapse-choices',
  summary: 'Save what to keep when the plan lapses (BL6)',
  description:
    'Only while a lapse is coming: a Premium or Gold subscription set to end at the period end, ' +
    'or in its grace period; otherwise 409 `illegal_state`. Every id must be the member’s own ' +
    'photo, clip or open conversation (404 `not_found`); the main photo must be kept, and the ' +
    'kept photos, clips and conversations must fit the role the member will hold after the lapse ' +
    '(`media.photos_max`, `media.clips_max`, `chat.open_conversations`), else 422 `validation`. ' +
    'Replaces any earlier choice for that subscription. Media above the limit stay hidden until ' +
    '`hide_until` (the lapse plus `lapse.hide_extras_days`, at most 90 days from the save; ' +
    'GAP-MOD10-43), then are deleted. Skipped, `billing.grace` applies the defaults (rule 11).',
  request: { body: { content: json(LapseChoicesPutSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'not_found',
      'illegal_state',
    ),
    200: { description: 'The saved choices.', content: json(LapseChoicesSchema) },
  },
});

export const lapseChoicesGetRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/lapse-choices',
  summary: 'What the plan lapse will keep (BL6)',
  description:
    'Only while a lapse is coming, as the PUT (409 `illegal_state` otherwise): the role after the ' +
    'lapse and its limits (`media.photos_max`, `media.clips_max`, `chat.open_conversations`; null ' +
    'is no limit), the saved choice or null, and `hide_until`: the saved one, else what a save ' +
    'now would get, null while `lapse.hide_extras_days` is unset.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'dependency_unavailable', 'illegal_state'),
    200: { description: 'The lapse and the choice.', content: json(LapseChoicesViewSchema) },
  },
});

export const internationalPutRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/international',
  summary: 'Save the international countries (GD2)',
  description:
    'Replaces the list. From a Gold member, or a verified member (Black Badge) in the Gold flow ' +
    '(GAP-MOD10-01): the countries are stored, and used only while a Gold role is active; saving ' +
    'records the flow’s international step. An unverified member gets 403 `entitlement`. Each ' +
    'country must take international members (`countries.allows_international`) and the list ' +
    'fits Gold’s `discovery.international_countries` (at most 5), else 422 `validation`. The ' +
    'member’s own country (`users.country`) is refused with `not_allowed` on its entry ' +
    '(`countries.<index>`; P-0938).',
  request: { body: { content: json(InternationalPutSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'entitlement',
    ),
    200: { description: 'The member’s countries, in order.', content: json(InternationalSchema) },
  },
});

// P-0922 (TRX-697, GAP-MOD10-112): GD2's read-back, so the app shows what is saved.
export const internationalGetRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/international',
  summary: 'Read the saved international countries (GD2)',
  description:
    'The countries the member saved with the PUT, in their saved order; an empty list when none ' +
    'are saved. Same access as the PUT: a Gold member, or a verified member (Black Badge) in the ' +
    'Gold flow (GAP-MOD10-01); an unverified member gets 403 `entitlement`. Reading records no ' +
    'step and grants nothing.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'entitlement'),
    200: { description: 'The member’s countries, in order.', content: json(InternationalSchema) },
  },
});

export const safetyBriefingAckRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/safety-briefing/ack',
  summary: 'Confirm the cross-border safety briefing (GD3)',
  description:
    'All four cards must have been viewed (422 `validation`). Same access as GD2: a Gold member, ' +
    'or a verified member in the Gold flow (403 `entitlement` otherwise); the flow’s ' +
    'safety-briefing step is recorded. The tick is stored with the server time and expires after ' +
    '`gold.briefing_refresh_months` (503 while that key is not set). Sent again while a tick of ' +
    'the same version has not expired, it answers that tick (idempotent).',
  request: { body: { content: json(SafetyBriefingAckPutSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'entitlement',
    ),
    200: { description: 'The stored tick.', content: json(SafetyBriefingAckSchema) },
  },
});

/** Every route of this file. */
export const MEMBER_PLAN_CHOICES_ROUTES = [
  lapseChoicesPutRoute,
  internationalPutRoute,
  safetyBriefingAckRoute,
] as const;

// P-0877 (TRX-652; GAP-MOD10-01, TRX-068): D15's steps and the paywall's pending action.

export const upgradeRoute = createRoute({
  ...member,
  method: 'get',
  path: '/upgrade',
  summary: 'The steps still needed for a plan (D15)',
  description:
    'For a verified member (Black Badge); an unverified member gets 403 `entitlement`. The flow’s ' +
    'steps in order (Premium: lifestyle, career, preferences, media, pay; Gold: international, ' +
    'safety_briefing, media, pay), each done once its own write has saved it, `pay` once the plan ' +
    'is held, and the first not done. A member who holds the plan or a higher one gets `held` ' +
    'and no steps. With the plan held, the open pending action for that gate is delivered once: ' +
    'an app read completes it and the app performs it; a web read shows it and leaves it open ' +
    '(P-0919). `media_limits` gives the plan’s photo and clip slots (P-0926), held or not.',
  request: { query: UpgradeQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement'),
    200: { description: 'The flow.', content: json(UpgradeViewSchema) },
  },
});

export const pendingActionPostRoute = createRoute({
  ...member,
  method: 'post',
  path: '/pending-actions',
  summary: 'Record the action that opened a paywall (P6, GD6)',
  description:
    'For a verified member (403 `entitlement` otherwise). The Premium gate takes like, somewhat, ' +
    'open_profile, open_chat and keep_talking; the Gold gate direct_spec and go_international ' +
    '(422 `validation` otherwise). Every kind but go_international names its member in ' +
    '`target_user_id`: another active member neither side has blocked (404 `not_found`). Replaces ' +
    'the open action of that gate; it expires after 30 days. Delivered once by `GET /v1/upgrade` ' +
    'when the plan is held.',
  request: { body: { content: json(PendingActionPostSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement', 'not_found'),
    201: { description: 'The recorded action.', content: json(PendingActionSummarySchema) },
  },
});
