import { createRoute, z } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  MEMBER_360_TAB_SCHEMAS,
  member360TabQuerySchema,
  Member360Schema,
  type Member360Tab,
} from '../schemas/admin-member-360';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// Member 360 on `/admin/v1` (MOD-05-API-03a and 03b; plan §4.1, §4.3 rules 1–3, 5–7, [ADM A10],
// TRX-218): the header and overview, and every tab, each its own operation with its own response
// schema.

const TAG = 'Admin members';

const READ_PROBLEMS = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'reauth_required',
  'not_found',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

const params = z.object({ id: z.uuid() });

export const adminMember360Route = createRoute({
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'users.read',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'get',
  path: '/members/{id}',
  summary: 'Member 360: the header and the overview',
  description:
    'The A10 header (photo flag, nickname, age, city and country, tier, status, verification, member since, last active, banners) and the overview (summary, profile strength, plan and entitlements, live restrictions, open reports and cases, the first timeline items up to `admin.member360_overview_items`, as the timeline tab gives them). Personal fields are masked (rule 3). Writes one `member.view` audit row in the transaction of the read (rule 7). A member outside the admin’s country or city scope, unknown or erased is 404 (rule 2).',
  request: { params },
  responses: {
    ...problemResponses(...READ_PROBLEMS),
    200: {
      description: 'The header and the overview.',
      content: { 'application/json': { schema: Member360Schema } },
    },
  },
});

/** The permission each tab needs beyond the guard's session (plan §3.2). */
export const MEMBER_360_TAB_PERMISSIONS = {
  profile: 'users.read',
  media: 'users.read',
  prompts: 'users.read',
  verification: 'users.read',
  devices: 'users.read',
  consents: 'users.read',
  audit: 'audit.read',
  billing: 'billing.read',
  safety: 'users.read',
  connections: 'users.read',
  notifications: 'users.read',
  support: 'support.tickets',
  // `privacy.requests` adds each row's detail; `users.read` alone gives the state and dates.
  'data-requests': 'users.read',
  timeline: 'users.read',
} as const satisfies Record<Member360Tab, string>;

const TAB_SUMMARIES: Record<Member360Tab, string> = {
  profile: 'Member 360: the profile tab',
  media: 'Member 360: the media tab',
  prompts: 'Member 360: the prompts tab',
  verification: 'Member 360: the verification tab',
  devices: 'Member 360: the devices and sessions tab',
  consents: 'Member 360: the consents tab',
  audit: 'Member 360: the audit tab',
  billing: 'Member 360: the billing tab',
  safety: 'Member 360: the safety tab',
  connections: 'Member 360: the connections tab',
  notifications: 'Member 360: the notifications tab',
  support: 'Member 360: the support tab',
  'data-requests': 'Member 360: the data requests tab',
  timeline: 'Member 360: the timeline tab',
};

const TAB_NOTES: Record<Member360Tab, string> = {
  profile:
    'Sensitive option sets (faith, faith practice, genotype) show only that they are answered and the consent they need; `profiles.location` is never returned; age stands in for the birth date (rules 3, 5).',
  media:
    'Slots in order and the history kept until `purge_after`, with the review results. Never a storage key or a URL.',
  prompts: 'Answers, voice metadata, transcripts, moderation and removed answers.',
  verification:
    'Applications, records, liveness sessions (never the video), face template metadata only, carrier checks, the masked phone, briefing acks, upgrade progress and pending actions (rule 5).',
  devices:
    'Device and session addresses and user agents masked; each session shows `client_kind` (`web` or `app`, the client that started it; sessions from before P-0517 read `app`); `password_credentials` gives `set_at`, `breach_checked_at` and `must_change` only; push tokens show their last four characters. Writes one `member.tab.view` audit row.',
  consents:
    'The current state per kind (`v_current_consents`) and the append-only history, with IP and user agent masked.',
  audit: 'The admin audit rows whose target is this member, newest first. Needs `audit.read`.',
  billing:
    'Subscriptions and their events, transactions, invoices, refunds, disputes, grants, trials, credits, lapse choices, provider customer ids (last four characters), role history and usage counters. No card data. Needs `billing.read`; writes one `member.tab.view` audit row.',
  safety:
    'Reports by and against the member, block counts (the blocked members’ ids only with `cases.read`, rule 5), hidden-by counts, cases, actions, restrictions, appeals, rule hits, trust signals, identity links, the trusted-contact count (never a contact, to any role), check-ins (never the location) and escalations. Writes one `member.tab.view` audit row.',
  connections:
    'Metadata only (rule 5): matches, intro sessions, conversations and the member’s seats in them, DM requests, owned groups, memberships, meet-ups, RSVPs, calls, reaction counts and Spotlight turns. Never a message, intro or DM text, preview or Direct Spec note.',
  notifications:
    'Preferences, push tokens (last four characters), quiet hours, the delivery log (template key only, never the params or the recipient), the inbox count and suppressions.',
  support:
    'Tickets (contact address masked), feedback and help-article votes. Needs `support.tickets`.',
  'data-requests':
    'Exports, account deletions and privacy requests: state and dates for `users.read`, the full row (never a stored file) in `detail` for a holder of `privacy.requests`.',
  timeline:
    'Typed items `{at, kind, ref: {table, id}}`, newest first, from the other tabs’ tables; the kinds are provisional (GAP-MOD05-12, TRX-218) and the console words them. Items of a tab the admin may not open are left out.',
};

const tabRoute = <T extends Member360Tab>(tab: T) =>
  createRoute({
    tags: [TAG],
    security: ADMIN_SESSION_SECURITY,
    [ADMIN_PERMISSION_EXTENSION]: MEMBER_360_TAB_PERMISSIONS[tab],
    [RATE_LIMIT_POLICY_EXTENSION]: null,
    method: 'get',
    path: `/members/{id}/${tab}`,
    summary: TAB_SUMMARIES[tab],
    description: `${TAB_NOTES[tab]} Each section returns its newest 25 rows and \`next_cursor\`; \`?section=\` returns that section only and \`&cursor=\` its next page. Every table read is one §3.2 lists for the tab (rule 6); personal fields are masked (rule 3). A member outside the admin’s scope, unknown or erased is 404 (rule 2).`,
    request: { params, query: member360TabQuerySchema(tab) },
    responses: {
      ...problemResponses(...READ_PROBLEMS, 'validation'),
      200: {
        description: `The ${tab} tab.`,
        content: { 'application/json': { schema: MEMBER_360_TAB_SCHEMAS[tab] } },
      },
    },
  });

export const adminMember360ProfileRoute = tabRoute('profile');
export const adminMember360MediaRoute = tabRoute('media');
export const adminMember360PromptsRoute = tabRoute('prompts');
export const adminMember360VerificationRoute = tabRoute('verification');
export const adminMember360DevicesRoute = tabRoute('devices');
export const adminMember360ConsentsRoute = tabRoute('consents');
export const adminMember360AuditRoute = tabRoute('audit');
// MOD-05-API-03b (TRX-218).
export const adminMember360BillingRoute = tabRoute('billing');
export const adminMember360SafetyRoute = tabRoute('safety');
export const adminMember360ConnectionsRoute = tabRoute('connections');
export const adminMember360NotificationsRoute = tabRoute('notifications');
export const adminMember360SupportRoute = tabRoute('support');
export const adminMember360DataRequestsRoute = tabRoute('data-requests');
export const adminMember360TimelineRoute = tabRoute('timeline');
