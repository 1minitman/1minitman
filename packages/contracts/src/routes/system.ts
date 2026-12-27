import { createRoute } from '@hono/zod-openapi';
import { HealthSchema, ReadinessSchema, WorkerHealthSchema } from '../schemas/system';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Probes are called by the platform's health checks: no credential and no rate-limit policy
// (none of the seeded `rate_limit_policies` names them).
//
// Outside `local` the origin lock (MOD-00 rule 9) answers 404 `not_found` to a request that did
// not come through Cloudflare, these probes included (P-0968: declared, GAP-MOD19-11).
const ORIGIN_LOCK = ['not_found'] as const;

export const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['System'],
  summary: 'Liveness probe',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ORIGIN_LOCK),
    200: {
      description: 'The service is running.',
      content: { 'application/json': { schema: HealthSchema } },
    },
  },
});

export const readinessRoute = createRoute({
  method: 'get',
  path: '/ready',
  tags: ['System'],
  summary: 'Readiness probe (database, Redis and migrations; the worker for information)',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ORIGIN_LOCK),
    200: {
      description: 'Every dependency is reachable.',
      content: { 'application/json': { schema: ReadinessSchema } },
    },
    // A probe answers 503 with its own body, not a problem document (1MM-STD-13 section 2.2).
    503: {
      description: 'At least one dependency is down.',
      content: { 'application/json': { schema: ReadinessSchema } },
    },
  },
});

/**
 * The worker's liveness (P-1087, TRX-863): its Redis heartbeat, fresh within 90 s. What the
 * OPS-06 uptime monitor polls; `/ready` never depends on it.
 */
export const workerHealthRoute = createRoute({
  method: 'get',
  path: '/health/worker',
  tags: ['System'],
  summary: 'Worker liveness probe (its heartbeat)',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...ORIGIN_LOCK),
    200: {
      description: 'The worker wrote its heartbeat within the last 90 seconds.',
      content: { 'application/json': { schema: WorkerHealthSchema } },
    },
    // A probe answers 503 with its own body, not a problem document (1MM-STD-13 section 2.2).
    503: {
      description: 'No heartbeat, or an older one: the worker is down or cannot reach Redis.',
      content: { 'application/json': { schema: WorkerHealthSchema } },
    },
  },
});
