import { createRoute, type z } from '@hono/zod-openapi';
import {
  OAuthLinkRequestSchema,
  OAuthLinkResponseSchema,
  OAuthLinkStartRequestSchema,
  OAuthSignInRequestSchema,
  OAuthSignInResponseSchema,
} from '../schemas/member-oauth';
import { ClientModeHeadersSchema } from '../schemas/member-auth';
import { CodeSentSchema } from '../schemas/member-signin';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Google and Apple sign-in (MOD-03-API-06a). All public: the provider's id token, or the S2 link
// token in the body, is the credential (GAP-MOD03-29).

const json = <T extends z.ZodType>(schema: T) => ({
  content: { 'application/json': { schema } },
  required: true,
});

const providerRoute = (provider: 'google' | 'apple', label: string, screen: string) =>
  createRoute({
    method: 'post',
    path: `/auth/oauth/${provider}`,
    tags: ['Member auth'],
    summary: `Sign in or sign up with ${label} (${screen})`,
    description:
      `Verifies the ${label} id token (signature, issuer, audience, expiry and the single-use ` +
      'nonce). `sign_in`: the identity signs its member in (`signed_in`, or ' +
      '`device_confirmation_required` on an unseen device); a verified e-mail of an account ' +
      'it is not linked to answers `link_required` (S2); otherwise `not_linked` (S1·E). ' +
      '`sign_up`: a new account at step 3, or `account_exists` (OB4) when the identity already ' +
      'has one; an e-mail match is `link_required` too. Nothing is linked silently (rule 16). ' +
      'Send `X-Client-Platform`. The web app sends `X-Client-Mode: web` and `X-CSRF: 1`: the ' +
      'refresh token is set in the HttpOnly cookie and left out of the answer (TRX-145).',
    security: NO_AUTH,
    [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip',
    request: { headers: ClientModeHeadersSchema, body: json(OAuthSignInRequestSchema) },
    responses: {
      ...problemResponses(
        'validation',
        'provider_token_invalid',
        'integrity_failed',
        'device_unavailable',
        'registration_closed',
        'age_gate_blocked',
        'provider_conflict',
        'rate_limited',
        'csrf_failed',
        'provider_error',
        'dependency_unavailable',
      ),
      200: {
        description: 'Signed in, a device to confirm, a link to prove, not linked, or OB4.',
        content: { 'application/json': { schema: OAuthSignInResponseSchema } },
      },
    },
  });

export const googleSignInRoute = providerRoute('google', 'Google', 'G1');
export const appleSignInRoute = providerRoute('apple', 'Apple', 'AP1');

export const oauthLinkStartRoute = createRoute({
  method: 'post',
  path: '/auth/oauth/link/start',
  tags: ['Member auth'],
  summary: 'E-mail the S2 link code (GAP-MOD03-64)',
  description:
    'Sends a code to the account behind the link token, for "Email me a code instead". One code ' +
    'per address a minute and five an hour (rule 6). The link token is not spent. An unknown or ' +
    'expired link token answers 401: start again with the provider.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { body: json(OAuthLinkStartRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'unauthenticated',
      'cooldown',
      'locked',
      'rate_limited',
      'dependency_unavailable',
    ),
    202: {
      description: 'The code is on its way.',
      content: { 'application/json': { schema: CodeSentSchema } },
    },
  },
});

export const oauthLinkRoute = createRoute({
  method: 'post',
  path: '/auth/oauth/link',
  tags: ['Member auth'],
  summary: 'Link the provider after proving the account (S2)',
  description:
    'The account password, or the code from `link/start`, proves the account; the identity is ' +
    'linked and the member signed in on this device (or asked to confirm it, rule 11). Wrong ' +
    'passwords count toward the account pause (423, rule 8). The link token is spent once. ' +
    'The web app sends `X-Client-Mode: web` and `X-CSRF: 1`: the refresh token is set in the ' +
    'HttpOnly cookie and left out of the answer (TRX-145).',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip',
  request: { headers: ClientModeHeadersSchema, body: json(OAuthLinkRequestSchema) },
  responses: {
    ...problemResponses(
      'validation',
      'unauthenticated',
      'invalid_credentials',
      'code_wrong',
      'code_expired',
      'locked',
      'provider_conflict',
      'rate_limited',
      'csrf_failed',
      'dependency_unavailable',
    ),
    200: {
      description: 'Linked and signed in, or the device must be confirmed first.',
      content: { 'application/json': { schema: OAuthLinkResponseSchema } },
    },
  },
});
