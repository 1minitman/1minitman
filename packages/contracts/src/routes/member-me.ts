import { createRoute } from '@hono/zod-openapi';
import {
  MeEntitlementsSchema,
  MemberSessionListSchema,
  MemberPasswordChangeSchema,
  MemberSessionParamSchema,
  MemberSettingsSchema,
  MemberSettingsUpdateSchema,
  MeSchema,
} from '../schemas/member-me';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';
import { memberGuardProblems, LIVE_MEMBER_STATUSES } from './member-guard';

// The member's own account (MOD-03-API-08; plan §4.1; GAP-MOD03-22, TRX-144). Every route takes
// the member access token. Signing out ends sessions at once: each ended session is put on the
// deny list before it is revoked, so a Redis failure answers 503 with nothing changed.

const common = (tag: string) => ({
  tags: [tag],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const ME = 'Member account';
const SESSIONS = 'Member sessions';

export const meRoute = createRoute({
  ...common(ME),
  method: 'get',
  path: '/me',
  summary: 'The signed-in member',
  description:
    'Identity, status, role, plan, onboarding step and language. `deletion_scheduled_for` is ' +
    'present only while the account is `deletion_pending` (rule 26). `presence_pref` and ' +
    '`status_note` are the member’s own D2 status as `PUT /v1/me/status` answers it ' +
    '(GAP-MOD07-41). `unread` carries the tab badges’ counts (TRX-035, P-0882): conversations ' +
    'with unread messages, new likes, unread activity and pending Direct Specs, each counted as ' +
    'its list counts; the app refreshes `/me` on the socket’s events.',
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES)),
    200: { description: 'The member.', content: json(MeSchema) },
  },
});

export const meEntitlementsRoute = createRoute({
  ...common(ME),
  method: 'get',
  path: '/me/entitlements',
  summary: "The member's entitlements",
  description:
    "Every entitlement key with its value for the member's role, read-only (ruling R2): a flag, " +
    'a limit, or `null` for unlimited. Cached for up to 10 minutes.',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'The resolved entitlements.', content: json(MeEntitlementsSchema) },
  },
});

export const meSettingsGetRoute = createRoute({
  ...common(ME),
  method: 'get',
  path: '/me/settings',
  summary: 'Settings',
  description: 'D17 settings and the app language; defaults until the member changes one.',
  responses: {
    ...problemResponses(...memberGuardProblems()),
    200: { description: 'The settings.', content: json(MemberSettingsSchema) },
  },
});

export const meSettingsPutRoute = createRoute({
  ...common(ME),
  method: 'put',
  path: '/me/settings',
  summary: 'Change settings',
  description:
    'Any subset of the settings; the others stay as they are (GAP-MOD03-22). Answers the whole ' +
    'object.',
  request: { body: { content: json(MemberSettingsUpdateSchema), required: true } },
  responses: {
    ...problemResponses(
      ...memberGuardProblems(),
      'validation',
      'maintenance',
      // P-1034 (TRX-810): Incognito on without discovery.incognito; a profile switch before the
      // profile exists.
      'entitlement',
      'illegal_state',
    ),
    200: { description: 'The settings.', content: json(MemberSettingsSchema) },
  },
});

export const meSessionsListRoute = createRoute({
  ...common(SESSIONS),
  method: 'get',
  path: '/me/sessions',
  summary: 'Signed-in devices',
  description: 'Live sessions, most recently used first; `current` marks this one (PM5).',
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES)),
    200: { description: 'The sessions.', content: json(MemberSessionListSchema) },
  },
});

export const meSessionDeleteRoute = createRoute({
  ...common(SESSIONS),
  method: 'delete',
  path: '/me/sessions/{id}',
  summary: 'Sign out one device',
  description: 'Ends that session at once. 404 when it is not a live session of this member.',
  request: { params: MemberSessionParamSchema },
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES), 'validation', 'not_found'),
    204: { description: 'Signed out.' },
  },
});

const othersDescription =
  'Ends every other session of the member at once; this one stays. Idempotent.';

export const meSessionsDeleteOthersRoute = createRoute({
  ...common(SESSIONS),
  method: 'delete',
  path: '/me/sessions',
  summary: 'Sign out every other device',
  description: `${othersDescription} The same as \`POST /v1/auth/logout-others\`.`,
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES)),
    204: { description: 'Every other session ended.' },
  },
});

export const logoutRoute = createRoute({
  ...common('Member auth'),
  method: 'post',
  path: '/auth/logout',
  summary: 'Sign out',
  description:
    "Ends this session at once, with its refresh token. Idempotent. In the web app's cookie " +
    'mode it also clears the refresh cookie.',
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES), 'csrf_failed'),
    204: { description: 'Signed out.' },
  },
});

export const logoutOthersRoute = createRoute({
  ...common('Member auth'),
  method: 'post',
  path: '/auth/logout-others',
  summary: 'Sign out every other device',
  description: `${othersDescription} The same as \`DELETE /v1/me/sessions\`.`,
  responses: {
    ...problemResponses(...memberGuardProblems(LIVE_MEMBER_STATUSES)),
    204: { description: 'Every other session ended.' },
  },
});

export const mePasswordRoute = createRoute({
  ...common(ME),
  method: 'put',
  path: '/me/password',
  summary: 'Change the password (PM7)',
  description:
    'M+: inside the re-auth window. A wrong current password counts toward the sign-in pause, as ' +
    'at re-auth. With `sign_out_others`, every other session ends at once. N19 tells the member ' +
    'by e-mail. A password that must be reset (PM6) changes only through reset: 409 ' +
    '`password_reset_required`, before the current password is read (GAP-MOD03-76).',
  request: { body: { content: json(MemberPasswordChangeSchema), required: true } },
  responses: {
    ...problemResponses(
      'validation',
      ...memberGuardProblems(),
      'reauth_required',
      'invalid_credentials',
      'locked',
      'password_reset_required',
    ),
    204: { description: 'Password changed.' },
  },
});
