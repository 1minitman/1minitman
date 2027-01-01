import { createRoute, z } from '@hono/zod-openapi';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, ONBOARDING_MEMBER_STATUSES } from './member-guard';

// A member's own notifications (MOD-11; NT1; TRX-037, TRX-1159; GAP-STD18-04): the app reports a
// tap on a push, so A26 can count opens. The id is the push `data.notification_id`.

export const NotificationIdParamsSchema = z.object({ id: z.uuid() });

export const openNotificationRoute = createRoute({
  tags: ['Member notifications'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post',
  path: '/me/notifications/{id}/opened',
  summary: 'Report that a push was opened (NT1)',
  description:
    "Marks the member's own push notification opened, from the push's `data.notification_id`, " +
    'when the member taps it (`openNotification`). No body. 204 again on a repeat. 404 when the ' +
    'member has no push with this id that was sent: another member’s id, an id of another ' +
    'channel, or a push not sent all answer alike. A push can reach a member still in sign-up, ' +
    'so those statuses may call it too.',
  request: { params: NotificationIdParamsSchema },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(ONBOARDING_MEMBER_STATUSES),
      'not_found',
      'dependency_unavailable',
    ),
    204: { description: 'Opened, or already opened.' },
  },
});
