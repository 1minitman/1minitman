import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  AdminNetworkEdgeTrafficQuerySchema,
  AdminNetworkEdgeTrafficSchema,
  AdminNetworkRollupQuerySchema,
  AdminNetworkRollupsSchema,
  AdminNetworkSamplePageSchema,
  AdminNetworkSampleQuerySchema,
  AdminNetworkTopQuerySchema,
  AdminNetworkTopSchema,
} from '../schemas/admin-network-reads';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The network reads (MOD-17-API-03a, P-0844; TRX-618; plan §3.2, §4.1, rule 10; [ADM A32]). Each
// needs `network.read`; none is audited. A range that ends before it starts, or is wider than
// `network.max_range_days`, is a 422 (`to: out_of_range`); with that setting missing, a 503.

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];
const base = {
  tags: ['Admin network: traffic'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const adminNetworkRollupsRoute = createRoute({
  ...base,
  method: 'get',
  path: '/network/rollups',
  summary: 'Request rollups',
  description:
    'The route rollups (`api_request_rollups`) over a range, as a series and totals, grouped by route, country, platform or status class, or by time alone. Buckets are minutes up to 24 hours, hours up to 7 days, then days (plan §3.2).',
  request: { query: AdminNetworkRollupQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: {
      description:
        'The series and totals. Latency over merged minutes and groups is not exact: `p50_ms` is the requests-weighted mean of the minute medians (an approximation), `p95_ms` and `p99_ms` the highest minute value.',
      content: json(AdminNetworkRollupsSchema),
    },
  },
});

export const adminNetworkSamplesRoute = createRoute({
  ...base,
  method: 'get',
  path: '/network/samples',
  summary: 'Sampled requests',
  description:
    'The sampled requests (`api_request_samples`: every 5xx and 1% of the rest), newest first, filtered like the rollups and by IP prefix. Prefixes only, never an address or a member id (rule 10).',
  request: { query: AdminNetworkSampleQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of samples.', content: json(AdminNetworkSamplePageSchema) },
  },
});

export const adminNetworkTopRoute = createRoute({
  ...base,
  method: 'get',
  path: '/network/top',
  summary: 'Top traffic by IP prefix, ASN, country, route or user agent',
  description:
    'The IP rollups (`api_request_ip_rollups`) over a range, summed by one dimension, the 20 with the most requests first. IP prefixes and ASNs carry what `risk_ips` knows of them.',
  request: { query: AdminNetworkTopQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The top list.', content: json(AdminNetworkTopSchema) },
  },
});

export const adminNetworkEdgeTrafficRoute = createRoute({
  ...base,
  method: 'get',
  path: '/network/edge-traffic',
  summary: 'Edge traffic from Cloudflare by country, status class or route',
  description:
    'GAP-MOD17-02 (P-1474; TRX-089): the zone traffic Cloudflare saw over a range, read live with no history, grouped by country, status class or route template. Paths are mapped to our own route templates; anything else is `other`, so no raw path or query string is shown. Until MOD-17-OPS-01 a placeholder answers: not configured in production (503), a fixed sample elsewhere (`sample: true`). Cloudflare unreachable, slow or not configured is a 503. Read only (rule 16); not audited.',
  request: { query: AdminNetworkEdgeTrafficQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'The edge traffic.', content: json(AdminNetworkEdgeTrafficSchema) },
  },
});
