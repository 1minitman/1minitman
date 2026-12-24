import { createRoute } from '@hono/zod-openapi';
import {
  AdminNetworkStreamEventSchema,
  AdminNetworkStreamQuerySchema,
} from '../schemas/admin-network-stream';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// The A32 Live stream (MOD-17-API-03b, P-0845; TRX-619; plan §4.1 "GET /network/stream",
// `network.read`, opt-in; §4.2 `network.sample`; rules 10 and 11).

export const adminNetworkStreamRoute = createRoute({
  method: 'get',
  path: '/network/stream',
  tags: ['Admin network: traffic'],
  summary: 'Live sampled requests',
  description:
    'One `text/event-stream` while the Live view is open. Each event is a `network.sample`: a request as it was sampled (every 5xx and 1% of the rest), with its prefix, never an address or a member id. Filtered on the server by route, status class, platform and country. A comment every 25 s keeps the connection open. Samples are published only while some stream is open, on any instance. While the stream is down (503 or a dropped connection), the view shows it is paused.',
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { query: AdminNetworkStreamQuerySchema },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'validation',
      'dependency_unavailable',
    ),
    200: {
      description: 'The stream; each `data` line is one `AdminNetworkStreamEvent`.',
      content: { 'text/event-stream': { schema: AdminNetworkStreamEventSchema } },
    },
  },
});
