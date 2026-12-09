import { createRoute } from '@hono/zod-openapi';
import { RefreshTokenRequestSchema, TokenPairSchema } from '../schemas/member-auth';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Member tokens (MOD-03-API-02). The refresh token in the body is the credential, so the
// operation declares no bearer scheme; no rate-limit policy names it (MOD-03 plan §4.1).

export const refreshTokenRoute = createRoute({
  method: 'post',
  path: '/auth/refresh',
  tags: ['Member auth'],
  summary: 'Exchange a refresh token for a new token pair',
  description:
    'Rotates the refresh token: the one sent stops working and the answer carries the next. ' +
    'A refresh token that was already used ends the whole session (`token_reuse`); a revoked, ' +
    'expired or ended session answers `session_expired` and the member signs in again. Send ' +
    'one refresh at a time.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    body: {
      content: { 'application/json': { schema: RefreshTokenRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      'unauthenticated',
      'session_expired',
      'token_reuse',
      'dependency_unavailable',
    ),
    200: {
      description: 'The new token pair.',
      content: { 'application/json': { schema: TokenPairSchema } },
    },
  },
});
