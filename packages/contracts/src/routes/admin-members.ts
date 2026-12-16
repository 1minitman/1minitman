import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { MemberRevealRequestSchema, MemberRevealSchema } from '../schemas/admin-members';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Member administration on `/admin/v1` (MOD-05; plan §4.1, §4.3 rules 1–3, 7). MOD-05-API-01:
// the PII reveal.

const TAG = 'Admin members';

const REVEAL_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'validation',
  'not_found',
] as const satisfies readonly ProblemCode[];

export const adminMemberRevealRoute = createRoute({
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'users.pii.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post',
  path: '/members/{id}/pii/reveal',
  summary: "Reveal a member's personal fields",
  description:
    'Rule 3: returns the named fields unmasked, to a holder of `users.pii.read`, with a reason and step-up (the permission’s flags). A member outside the admin’s country or city scope, unknown or erased is 404. One `member.pii.reveal` audit row names the fields, never their values. A refused reveal (out of scope, unknown or erased, or a row not the member’s) writes one `member.pii.reveal.denied` row instead, in its own transaction, with the fields asked for and the cause, never a value; the answer is the same 404 (TRX-218). `reveal_until` is now + `admin.pii_reveal_seconds`. Answered with `Cache-Control: no-store`; no `Idempotency-Key`, so a value is never kept for a replay.',
  request: {
    params: z.object({ id: z.uuid() }),
    body: {
      content: { 'application/json': { schema: MemberRevealRequestSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(...REVEAL_PROBLEMS),
    200: {
      description: 'The named fields, unmasked.',
      headers: z.object({ 'Cache-Control': z.literal('no-store') }),
      content: { 'application/json': { schema: MemberRevealSchema } },
    },
  },
});
