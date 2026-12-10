import { createRoute, z } from '@hono/zod-openapi';
import {
  AddSignInMethodRequestSchema,
  SignInMethodKindSchema,
  SignInMethodsSchema,
} from '../schemas/member-sign-in-methods';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A member's sign-in methods (MOD-03-API-06b; D17; rule 17; GAP-MOD03-67 to -74; TRX-162).

/** Refusals of the member guard (GAP-MOD03-62) that the catalogue words today. */
const MEMBER_GUARD = ['unauthenticated', 'session_expired', 'suspended'] as const;

export const listSignInMethodsRoute = createRoute({
  method: 'get',
  path: '/me/sign-in-methods',
  tags: ['Member account'],
  summary: 'List my sign-in methods (D17)',
  description:
    'The password, Google, Apple and sign-in phone of this account, each with whether it can ' +
    'be removed: never the only one (rule 17). Needs a member session, no re-authentication.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  responses: {
    ...problemResponses(...MEMBER_GUARD, 'dependency_unavailable'),
    200: {
      description: 'The methods.',
      content: { 'application/json': { schema: SignInMethodsSchema } },
    },
  },
});

export const addSignInMethodRoute = createRoute({
  method: 'post',
  path: '/me/sign-in-methods',
  tags: ['Member account'],
  summary: 'Add Google, Apple or a password (D17)',
  description:
    'Google or Apple: a fresh id token and its raw nonce, verified as at sign-in; an identity ' +
    'live on another account is 409 `provider_conflict`. Password: only when the account has ' +
    'none (change one with `PUT /v1/me/password`), with the sign-up password rules. A method the ' +
    'account already has is 409 `method_already_linked`. Needs re-authentication in the last ' +
    'five minutes (rule 25). Answers the full list.',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: 'login.ip',
  request: {
    body: {
      content: { 'application/json': { schema: AddSignInMethodRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'reauth_required',
      'provider_token_invalid',
      'method_already_linked',
      'provider_conflict',
      'rate_limited',
      'provider_error',
      'dependency_unavailable',
    ),
    200: {
      description: 'Added; the methods now.',
      content: { 'application/json': { schema: SignInMethodsSchema } },
    },
  },
});

export const removeSignInMethodRoute = createRoute({
  method: 'delete',
  path: '/me/sign-in-methods/{method}',
  tags: ['Member account'],
  summary: 'Remove a sign-in method (D17)',
  description:
    'Unlinks Google or Apple, deletes the password, or stops the phone signing in (the number ' +
    'stays on the account). The only method cannot be removed: 409 `last_method` (rule 17). ' +
    'Sessions stay signed in. Needs re-authentication in the last five minutes (rule 25).',
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  request: { params: z.object({ method: SignInMethodKindSchema }) },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'reauth_required',
      'not_found',
      'last_method',
      'dependency_unavailable',
    ),
    204: { description: 'Removed.' },
  },
});
