import { createRoute } from '@hono/zod-openapi';
import {
  AnnouncementIdParamsSchema,
  MemberAnnouncementListSchema,
  MemberAnnouncementQuerySchema,
} from '../schemas/announcements';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// A member's in-app announcements (MOD-11-API-05c-b; D1 banner, D16 card; TRX-037, TRX-174;
// GAP-MOD11-04, -41, -46, -47).

/** Refusals of the member guard (GAP-MOD03-62) that the catalogue words today. */
const MEMBER_GUARD = ['unauthenticated', 'session_expired', 'suspended'] as const;
const member = {
  tags: ['Member announcements'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

export const listMemberAnnouncementsRoute = createRoute({
  ...member,
  method: 'get',
  path: '/me/announcements',
  summary: 'My announcements for one placement (D1, D16)',
  description:
    'The published announcements in their window for this placement whose audience matches the ' +
    'member (GAP-MOD11-41), leaving out the ones they dismissed: by `priority` (1 first), then ' +
    'the newest start, at most 20. Each carries its keys and their published text in the ' +
    "member's locale, else `en` (rule 14). A member who is not `active` sees none (GAP-MOD11-46).",
  request: { query: MemberAnnouncementQuerySchema },
  responses: {
    ...problemResponses('validation', ...MEMBER_GUARD, 'dependency_unavailable'),
    200: {
      description: 'The announcements, possibly none.',
      content: { 'application/json': { schema: MemberAnnouncementListSchema } },
    },
  },
});

export const dismissMemberAnnouncementRoute = createRoute({
  ...member,
  method: 'post',
  path: '/me/announcements/{id}/dismiss',
  summary: 'Dismiss an announcement (D1, D16)',
  description:
    'Hides it from this member for good. 204 again on a repeat; 404 when the member cannot see ' +
    'it (not published, outside its window, or not for them); 409 `illegal_state`, cause ' +
    '`not_dismissible`, when it cannot be dismissed (GAP-MOD11-47).',
  request: { params: AnnouncementIdParamsSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'not_found',
      'illegal_state',
      'dependency_unavailable',
    ),
    204: { description: 'Dismissed.' },
  },
});
