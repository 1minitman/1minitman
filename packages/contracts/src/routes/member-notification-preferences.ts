import { createRoute } from '@hono/zod-openapi';
import { ActivityPageSchema, ActivityQuerySchema } from '../schemas/activity';
import {
  NotificationPreferencesSchema,
  NotificationPreferencesUpdateSchema,
} from '../schemas/notification-preferences';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// NT1 preferences and the D16 activity inbox (MOD-11-API-03, slice C; MOD-11 rules 3–9;
// TRX-037, TRX-190; GAP-MOD11-03, GAP-MOD11-71).

/** Refusals of the member guard that these routes can give. */
const MEMBER_GUARD = ['unauthenticated', 'session_expired', 'suspended'] as const;
const preferences = {
  tags: ['Member notification preferences'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const activity = {
  tags: ['Member activity'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};

const PREFERENCES_DESCRIPTION =
  'One entry per category in `sort` order, each with its push and e-mail switches: only the ' +
  'channels its active templates use, both for a marketing category (in-app has no switch). A switch reads the member’s ' +
  'choice, else the category default; a locked switch (transactional category, or a required ' +
  'channel of one of its templates, rule 5) reads on. `news` reads on only with a current ' +
  '`marketing` consent (rule 6). Quiet hours and discreet mode come from the member’s settings, ' +
  'else the defaults (on, 23:00–07:00; discreet off). `push_permission` sums up the phone’s ' +
  'permission from the member’s push tokens.';

export const getNotificationPreferencesRoute = createRoute({
  ...preferences,
  method: 'get',
  path: '/me/notification-preferences',
  summary: 'My notification preferences (NT1)',
  description: PREFERENCES_DESCRIPTION,
  responses: {
    ...problemResponses(...MEMBER_GUARD, 'dependency_unavailable'),
    200: {
      description: 'The preferences.',
      content: { 'application/json': { schema: NotificationPreferencesSchema } },
    },
  },
});

export const updateNotificationPreferencesRoute = createRoute({
  ...preferences,
  method: 'put',
  path: '/me/notification-preferences',
  summary: 'Change my notification preferences (NT1)',
  description:
    'Any of `preferences`, `quiet_hours` and `discreet_mode`; what is left out stays as it is, ' +
    'and the answer is the whole object, as `GET` gives it. All or nothing: a refused change ' +
    'saves nothing. 409 `category_locked` for turning off a locked switch (turning one on is ' +
    'accepted and changes nothing); 403 `consent_missing` for turning `news` on without a ' +
    'current `marketing` consent; 422 `validation` for an unknown category, a channel the ' +
    'category does not offer, the same switch twice, or quiet hours that start when they end. ' +
    '`discreet_mode` is the same setting `PUT /v1/me/settings` writes (GAP-MOD11-03).',
  request: {
    body: {
      content: { 'application/json': { schema: NotificationPreferencesUpdateSchema } },
      required: true,
    },
  },
  responses: {
    ...problemResponses(
      'validation',
      ...MEMBER_GUARD,
      'consent_missing',
      'category_locked',
      'dependency_unavailable',
    ),
    200: {
      description: 'The preferences after the change.',
      content: { 'application/json': { schema: NotificationPreferencesSchema } },
    },
  },
});

export const listActivityRoute = createRoute({
  ...activity,
  method: 'get',
  path: '/me/activity',
  summary: 'My activity inbox (D16)',
  description:
    'The member’s inbox rows, newest first, with the count of unread rows. Each row carries ' +
    'the template’s title and body keys and its values: the app renders the text (TRX-190). ' +
    'Rows are kept 180 days.',
  request: { query: ActivityQuerySchema },
  responses: {
    ...problemResponses('validation', ...MEMBER_GUARD, 'dependency_unavailable'),
    200: {
      description: 'One page of the inbox.',
      content: { 'application/json': { schema: ActivityPageSchema } },
    },
  },
});

export const readAllActivityRoute = createRoute({
  ...activity,
  method: 'post',
  path: '/me/activity/read-all',
  summary: 'Mark all my activity read (D16)',
  description:
    'Marks every unread row of the member read; 204 also when none is unread. The member’s ' +
    'other devices are told to refresh (`inbox.changed`).',
  responses: {
    ...problemResponses(...MEMBER_GUARD, 'dependency_unavailable'),
    204: { description: 'All read.' },
  },
});
