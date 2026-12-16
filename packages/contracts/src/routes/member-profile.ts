import { createRoute } from '@hono/zod-openapi';
import { IfMatchHeadersSchema } from '../schemas/headers';
import { ProfilePatchSchema, ProfileSchema } from '../schemas/member-profile';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems } from './member-guard';

// MOD-04-API-01 (P-0384; MOD-04 plan §4.1, §4.3 rules 1–5). The nickname is changed with MOD-03's
// `PUT /v1/me/nickname` (ruling R12), not here.

const json = <T>(schema: T) => ({ 'application/json': { schema } });

export const profilePatchRoute = createRoute({
  tags: ['Member profile'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'patch',
  path: '/me/profile',
  summary: 'Change the profile',
  description:
    'PM3, P1 and P2 fields: bio, intention, height, relationship history, job title, employer, ' +
    'industry and spoken languages (at most 6). `If-Match` carries the version last read (the ' +
    '`ETag` of `GET /v1/me`); a missing one is 428 and a stale one 412 with nothing changed. Bio, ' +
    'job title and employer pass the contact-detail filter (422 `validation`, field reason ' +
    '`contact_details`). Profile strength is recomputed (TRX-069). The response is the profile with ' +
    'its new `ETag`.',
  request: {
    headers: IfMatchHeadersSchema,
    body: { content: json(ProfilePatchSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'dependency_unavailable',
      'validation',
      'precondition_required',
      'precondition_failed',
      'not_found',
    ),
    200: { description: 'The profile, with its new `ETag`.', content: json(ProfileSchema) },
  },
});
