import { createRoute } from '@hono/zod-openapi';
import { z } from '@hono/zod-openapi';
import {
  ClientModeHeadersSchema,
  RefreshTokenRequestSchema,
  TokenPairSchema,
  WebAccessTokenSchema,
} from '../schemas/member-auth';
import {
  MEMBER_REFRESH_SECURITY,
  problemResponses,
  RATE_LIMIT_POLICY_EXTENSION,
} from './operation';

// Member tokens (MOD-03-API-02). The refresh token in the body, or the web app's refresh cookie
// (MOD-03-API-09), is the credential, so the operation declares no bearer scheme; no rate-limit
// policy names it (MOD-03 plan §4.1).

export const refreshTokenRoute = createRoute({
  method: 'post',
  path: '/auth/refresh',
  tags: ['Member auth'],
  summary: 'Exchange a refresh token for a new token pair',
  description:
    'Rotates the refresh token: the one sent stops working and the answer carries the next. ' +
    'A refresh token that was already used ends the whole session (`token_reuse`); a revoked, ' +
    'expired or ended session answers `session_expired` and the member signs in again. Send ' +
    'one refresh at a time. The web app sends `X-Client-Mode: web` and `X-CSRF: 1` with no ' +
    'refresh token: the API reads its cookie, sets the next one and answers the access token ' +
    'only; a refusal also clears the cookie.',
  security: MEMBER_REFRESH_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: {
    headers: ClientModeHeadersSchema,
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
      'csrf_failed',
      'dependency_unavailable',
    ),
    200: {
      description: 'The new token pair; in cookie mode, the access token only.',
      content: {
        'application/json': { schema: z.union([TokenPairSchema, WebAccessTokenSchema]) },
      },
    },
  },
});
