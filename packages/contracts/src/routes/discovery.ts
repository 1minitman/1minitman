import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminSpotlightActionSchema,
  AdminSpotlightListSchema,
  AdminSpotlightQuerySchema,
  AdminSpotlightTurnSchema,
  DeckQuerySchema,
  DeckSchema,
  HiddenMemberPageSchema,
  LikesFilterSchema,
  LikesPageSchema,
  LikesQuerySchema,
  LikesSummarySchema,
  MatchIdParamsSchema,
  MemberStatusSavedSchema,
  MemberStatusSchema,
  ReactionRequestSchema,
  ReactionResultSchema,
  ReactionTargetSchema,
  ReactionUndoneSchema,
  SpecProfileSchema,
  SpotlightOptOutSchema,
  SpotlightViewSchema,
  UserIdParamsSchema,
} from '../schemas/discovery';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import { CursorQuerySchema } from '../schemas/pagination';
import { MatchSummarySchema } from '../schemas/messaging';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// Discovery, reactions, matching and Spotlight (MOD-07-API-01, P-0425; MOD-07 plan §4.1; TRX-228).
// The member routes are registered in the API's OpenAPI document before their handlers exist
// (`apps/api` `surfaces/docs-only.ts`, marked `x-1mm-status: not-built`): they answer 404 until
// the handler task mounts them. The admin routes are registered only by MOD-07-API-08, so the
// admin document never lists an unaudited write. Not here: `POST /v1/specs/{userId}/share`
// (GAP-MOD07-03, not built until decided) and `GET /v1/discovery/count` (MOD-04-API-02 defines
// it; MOD-07-API-02 extends it, if needed, once that lands).

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const member = {
  tags: ['Discovery'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const reactionLimited = { ...member, [RATE_LIMIT_POLICY_EXTENSION]: 'reactions.user' };

export const discoveryDeckRoute = createRoute({
  ...member,
  method: 'get',
  path: '/discovery/deck',
  summary: 'The discovery deck (D1)',
  description:
    'Up to 10 cards for the tab, the daily counter, and the scarcity, empty or opening-soon block when it applies (rules 12–17). At the daily cap: 402 `quota_exhausted` with `limit`, `used` and `upsell` (`B0` for unverified, `D15` Premium for verified Free; rule 11). `international` needs `discovery.international` (Gold). `nearby` and `new` have no rule yet (GAP-MOD07-32, GAP-MOD07-33): 422 `validation` with `tab` `not_allowed`.',
  request: { query: DeckQuerySchema },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'quota_exhausted',
      'entitlement',
      'restricted',
      'profile_paused',
    ),
    200: { description: 'One page of the deck.', content: json(DeckSchema) },
  },
});

export const specProfileRoute = createRoute({
  ...member,
  method: 'get',
  path: '/specs/{userId}',
  summary: 'A spec profile (D4)',
  description:
    'The profile shaped by the viewer’s role (rule 18). Without the Black Badge: 403 `entitlement` (upsell `B0`; the pending action `open_profile` is stored). 404 for a blocked, hidden, restricted or unknown member.',
  request: { params: UserIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement', 'not_found'),
    200: { description: 'The profile.', content: json(SpecProfileSchema) },
  },
});

export const reactionCreateRoute = createRoute({
  ...reactionLimited,
  method: 'post',
  path: '/reactions',
  summary: 'React to a card: Like, Somewhat or Pass (D1, D4)',
  description:
    'Written only through `record_reaction()` (rules 1–8). `client_id` is the outbox key: a replay returns the first outcome with `replayed: true` and writes nothing. Pass is open to everyone and returns `undo_until`; Like and Somewhat need the Black Badge (403 `entitlement`, upsell `B0`; the pending action is stored). `match` is set when this reaction completed or upgraded the pair’s match. The target must be a card served to the member that local day or the day before (`feed:served:*`), else 404 `not_found`; 503 `dependency_unavailable` when that cannot be checked. 404 `not_found` too for a target that is not active, is hidden, or is blocked either way (MOD-09 rule 12: a block is never told). 403 `restricted` for a member restricted from `discovery` or `new_conversations` (MOD-07-API-04). The member’s first reaction to a target in a local day spends one daily spec view (rule 10; MOD-07-API-03); at the cap: 402 `quota_exhausted` with `limit`, `used` and `upsell` (`B0` for unverified, `D15` Premium for verified Free; rule 11), nothing written. A replay, a second reaction to the same target that day, and Undo or Rewind spend and refund nothing.',
  request: { body: { content: json(ReactionRequestSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'quota_exhausted',
      'entitlement',
      'restricted',
      'profile_paused',
      'not_found',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: { description: 'The reaction.', content: json(ReactionResultSchema) },
  },
});

export const reactionUndoRoute = createRoute({
  ...reactionLimited,
  method: 'post',
  path: '/reactions/undo',
  summary: 'Undo a Pass inside the Undo window (D1)',
  description:
    'Inside `undo_until` only; the card returns and the pass cooldown is removed (rule 9). 409 `nothing_to_undo` when the window has passed or there is no Pass. Naturally idempotent.',
  request: { body: { content: json(ReactionTargetSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'nothing_to_undo', 'rate_limited'),
    200: { description: 'Undone.', content: json(ReactionUndoneSchema) },
  },
});

export const reactionRewindRoute = createRoute({
  ...reactionLimited,
  method: 'post',
  path: '/reactions/rewind',
  summary: 'Rewind a Pass at any time (Gold)',
  description:
    'Needs `discovery.rewind` (403 `entitlement`, upsell `D15` Gold); removes the pass cooldown (rule 9). 409 `nothing_to_undo` when there is no Pass. Naturally idempotent.',
  request: { body: { content: json(ReactionTargetSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'entitlement',
      'nothing_to_undo',
      'rate_limited',
    ),
    200: { description: 'Rewound.', content: json(ReactionUndoneSchema) },
  },
});

export const specHideRoute = createRoute({
  ...member,
  method: 'post',
  path: '/specs/{userId}/hide',
  summary: 'Hide a member from My Specs (D4)',
  description: 'The member is not told; reversible in H5 (rule 22). Naturally idempotent.',
  request: { params: UserIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found'),
    204: { description: 'Hidden.' },
  },
});

export const myHiddenRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/hidden',
  summary: 'The people the caller hid (H5)',
  description:
    'Members hidden from My Specs (D4), newest first: the counterpart of ' +
    '`DELETE /v1/me/hidden/{userId}`. Nickname and photo are null for someone no longer shown ' +
    'to the caller (deleted, blocked either way, or their profile hidden); the row stays so it ' +
    "can be shown again. The blocked list is MOD-09's `GET /v1/me/blocked`.",
  request: { query: CursorQuerySchema },
  responses: {
    ...problemResponses('validation', ...memberGuardProblems()),
    200: { description: 'One page of hidden members.', content: json(HiddenMemberPageSchema) },
  },
});

export const specUnhideRoute = createRoute({
  ...member,
  method: 'delete',
  path: '/me/hidden/{userId}',
  summary: 'Show a hidden member again (H5)',
  description:
    'Naturally idempotent. 404 `not_found` for an unknown member and for a blocked pair either way, alike, as hide answers (P-1020).',
  request: { params: UserIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'not_found'),
    204: { description: 'Shown again.' },
  },
});

export const likesListRoute = createRoute({
  ...member,
  method: 'get',
  path: '/likes',
  summary: 'Likes received or sent (D7)',
  description:
    'Received likes without `likes.see_who` come as a count and blurred items only, never an identity or a sharp image (rule 19). `sort` and `kinds` need `likes.sort_filter` (403 `entitlement`, upsell `D15` Premium). Reading a received page sets `seen_by_target_at` (rule 21).',
  request: { query: LikesQuerySchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement'),
    200: { description: 'One page.', content: json(LikesPageSchema) },
  },
});

export const likesSummaryRoute = createRoute({
  ...member,
  method: 'get',
  path: '/likes/summary',
  summary: 'New likes and counts per kind (D1 tab badge, D7F)',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'The summary.', content: json(LikesSummarySchema) },
  },
});

export const likesFilterRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/likes-filter',
  summary: 'Save the likes sort and filter (D7F)',
  description: 'Needs `likes.sort_filter` (rule 20). Naturally idempotent.',
  request: { body: { content: json(LikesFilterSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement'),
    200: { description: 'Saved.', content: json(LikesFilterSchema) },
  },
});

export const spotlightViewRoute = createRoute({
  ...member,
  method: 'get',
  path: '/spotlight',
  summary: 'My Spotlight turn (MF6)',
  description:
    'The live or next turn and its stats, for paid tiers (403 `entitlement` for Free, with the upsell). 404 `feature_disabled` while `spotlight.enabled` is off.',
  responses: {
    ...problemResponses(...memberGuardProblems(), 'entitlement', 'feature_disabled'),
    200: { description: 'The turn and the opt-out.', content: json(SpotlightViewSchema) },
  },
});

export const spotlightOptOutRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/spotlight',
  summary: 'Opt out of Spotlight (MF6)',
  description:
    '`profiles.spotlight_opt_out`. 404 `feature_disabled` while `spotlight.enabled` is off. Naturally idempotent.',
  request: { body: { content: json(SpotlightOptOutSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement', 'feature_disabled'),
    200: { description: 'Saved.', content: json(SpotlightOptOutSchema) },
  },
});

export const memberStatusRoute = createRoute({
  ...member,
  method: 'put',
  path: '/me/status',
  summary: 'Set presence and the status note (D2)',
  description:
    '`invisible` needs `presence.invisible` (403 `entitlement`, upsell `D15` Gold). The note is at most 40 characters and passes the contact-detail filter (422 `validation`, field codes `too_long`, `contact_details`; rule 24). Naturally idempotent.',
  request: { body: { content: json(MemberStatusSchema), required: true } },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement'),
    200: { description: 'Saved.', content: json(MemberStatusSavedSchema) },
  },
});

export const matchViewRoute = createRoute({
  ...member,
  method: 'get',
  path: '/matches/{id}',
  summary: 'A match or maybe match (D5, MF1)',
  description:
    'The match, the other member’s card, `intro_expires_at`, the intro session id, and (MOD-08-API-02, GAP-MOD07-16) the session’s `intro_status` and `decide_by`, null before a session exists. Reading it sets the reader’s `seen_by_*_at` (rule 21). 404 when the reader is not a participant, or (P-1030) the match is no longer `active`: intro expired, moved on, unmatched, blocked or closed all answer as an unknown id.',
  request: { params: MatchIdParamsSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(), 'validation', 'entitlement', 'not_found'),
    200: { description: 'The match.', content: json(MatchSummarySchema) },
  },
});

/** The member routes registered docs-only, in the order of plan §4.1. */
export const DISCOVERY_MEMBER_ROUTES = [
  discoveryDeckRoute,
  specProfileRoute,
  reactionCreateRoute,
  reactionUndoRoute,
  reactionRewindRoute,
  specHideRoute,
  specUnhideRoute,
  likesListRoute,
  likesSummaryRoute,
  likesFilterRoute,
  spotlightViewRoute,
  spotlightOptOutRoute,
  memberStatusRoute,
  matchViewRoute,
] as const;

// ---- Admin: registered by MOD-07-API-08, not before. ----

const admin = {
  tags: ['Admin Spotlight'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'spotlight.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const ADMIN_READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
] as const satisfies readonly ProblemCode[];
const ADMIN_WRITE = [
  ...ADMIN_READ,
  'validation',
  'not_found',
  'illegal_state',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const turnParams = z.object({ id: z.uuid() });

export const adminSpotlightListRoute = createRoute({
  ...admin,
  method: 'get',
  path: '/spotlight',
  summary: 'Spotlight turns for a week and city (A24)',
  description: 'Scoped by country or city [ADM §1.1]. A read: no audit row.',
  request: { query: AdminSpotlightQuerySchema },
  responses: {
    // An admin route: the admin session problems, not the member guard's; an unknown or
    // out-of-scope city reads as missing, so scope cannot be probed (P-0630, C3; MOD-01 rule 2).
    ...problemResponses(...ADMIN_READ, 'validation', 'not_found'),
    200: { description: 'The turns.', content: json(AdminSpotlightListSchema) },
  },
});

export const adminSpotlightSkipRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/spotlight/{id}/skip',
  summary: 'Skip a scheduled Spotlight turn (A24)',
  description:
    'Only a `scheduled` turn (else 409 `illegal_state`). Reason required; audit action `spotlight.turn.skip`.',
  request: {
    params: turnParams,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminSpotlightActionSchema), required: true },
  },
  responses: {
    ...problemResponses(...ADMIN_WRITE),
    200: { description: 'Skipped.', content: json(AdminSpotlightTurnSchema) },
  },
});

export const adminSpotlightCancelRoute = createRoute({
  ...admin,
  method: 'post',
  path: '/spotlight/{id}/cancel',
  summary: 'Cancel a scheduled Spotlight turn (A24)',
  description:
    'Only a `scheduled` turn (else 409 `illegal_state`). Reason required; audit action `spotlight.turn.cancel`.',
  request: {
    params: turnParams,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminSpotlightActionSchema), required: true },
  },
  responses: {
    ...problemResponses(...ADMIN_WRITE),
    200: { description: 'Cancelled.', content: json(AdminSpotlightTurnSchema) },
  },
});

/** The admin routes MOD-07-API-08 registers. */
export const SPOTLIGHT_ADMIN_ROUTES = [
  adminSpotlightListRoute,
  adminSpotlightSkipRoute,
  adminSpotlightCancelRoute,
] as const;
