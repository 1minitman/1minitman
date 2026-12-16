import { createRoute } from '@hono/zod-openapi';
import { EventBatchRequestSchema, EventBatchResponseSchema } from '../schemas/events';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// MOD-18-API-02 (MOD-18 plan §4.1, rules 1–10; TRX-173). Member only: an anonymous batch is
// refused until GAP-MOD18-01 is decided (rule 3).

export const eventBatchRoute = createRoute({
  method: 'post',
  path: '/events',
  tags: ['Analytics'],
  summary: 'Send a batch of product events',
  description:
    'Stored only while the member allows analytics; otherwise every event is dropped and ' +
    'nothing is written (rule 1). Unknown names, invalid properties and ids already received ' +
    'are dropped and counted, never refused. 503 while `analytics.batch_max_events` is not set ' +
    '(GAP-MOD18-18) or the de-duplication store is unavailable (TRX-173).',
  security: MEMBER_TOKEN_SECURITY,
  // `events.user` waits for the owner's value (GAP-MOD18-18); the route names it, but it is not
  // seeded, so no policy is declared until it is.
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: { content: { 'application/json': { schema: EventBatchRequestSchema } }, required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'validation',
      'rate_limited',
      'dependency_unavailable',
    ),
    200: {
      description: 'Counted.',
      content: { 'application/json': { schema: EventBatchResponseSchema } },
    },
  },
});
