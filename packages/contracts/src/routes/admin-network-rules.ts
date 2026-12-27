import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import { AdminApprovalAcceptedSchema } from '../schemas/admin';
import {
  AdminIpRuleCreateSchema,
  AdminIpRuleIdParamsSchema,
  AdminIpRuleListQuerySchema,
  AdminIpRulePageSchema,
  AdminIpRulePatchSchema,
  AdminNetworkWafSchema,
} from '../schemas/admin-network-rules';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// IP allow and deny rules (MOD-17-API-04, P-0773; MOD-17 plan §4.1, rules 1–5, 9; [ADM A32];
// TRX-548). Reading needs `network.read`; every change is an approval request (202) under
// `security.ip_lists` (reason, approval, step-up), checked when asked and again when approved.

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const READ = [
  ...ADMIN_SESSION_PROBLEMS,
  'permission',
  'validation',
] as const satisfies readonly ProblemCode[];
const WRITE = [
  ...READ,
  'reauth_required',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
] as const satisfies readonly ProblemCode[];
const TAG = 'Admin network: IP rules';
const base = { tags: [TAG], security: ADMIN_SESSION_SECURITY, [RATE_LIMIT_POLICY_EXTENSION]: null };

export const adminIpRuleListRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  method: 'get',
  path: '/network/ip-rules',
  summary: 'IP allow and deny rules',
  description:
    'Newest first. Filter by `list`, `scope`, `state` (`live`, `expired`, `removed`) and `contains` (an address inside the rule). The API enforces a live rule at once (MOD-17-API-02); the edge copy is the sync job’s (MOD-17-WRK-01).',
  request: { query: AdminIpRuleListQuerySchema },
  responses: {
    ...problemResponses(...READ),
    200: { description: 'One page of rules.', content: json(AdminIpRulePageSchema) },
  },
});

export const adminIpRuleCreateRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'security.ip_lists',
  method: 'post',
  path: '/network/ip-rules',
  summary: 'Ask to add an IP rule',
  description:
    'An approval request (202) under `security.ip_lists`; the rule is written when a second holder approves (the requester cannot). 422 for a CIDR that is not canonical, a deny rule of scope `all` whose size Cloudflare’s IP Access Rules do not take (field `cidr`, code `not_allowed`; a single address, IPv4 /16 or /24, IPv6 /32, /48 or /64), a deny rule without an expiry or beyond 90 days (rule 3), or a change that would leave no live super-admin session able to reach the console without `confirm_lockout` (rule 9, field code `self_lockout`). 409 `duplicate` when a live rule or a pending request has the same network, list and scope. Checked when asked and again when approved. Audited as `security.ip_rule.create.request`, then `security.ip_rule.create`; the network and label are masked in the audit rows.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminIpRuleCreateSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE, 'duplicate', 'illegal_state', 'dependency_unavailable'),
    202: { description: 'Sent for approval.', content: json(AdminApprovalAcceptedSchema) },
  },
});

export const adminIpRulePatchRoute = createRoute({
  ...base,
  [ADMIN_PERMISSION_EXTENSION]: 'security.ip_lists',
  method: 'patch',
  path: '/network/ip-rules/{id}',
  summary: 'Ask to change or remove an IP rule',
  description:
    'An approval request (202) under `security.ip_lists`: a new expiry (a deny rule within 90 days of its creation, rule 3), a new label, or removal (rule 5: a live deny rule may be removed, with approval). 409 `illegal_state` for a removed rule; 422 for the self-lockout of rule 9 without `confirm_lockout`. Audited as `security.ip_rule.update` or `security.ip_rule.remove` (each with `.request`).',
  request: {
    params: AdminIpRuleIdParamsSchema,
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminIpRulePatchSchema), required: true },
  },
  responses: {
    ...problemResponses(...WRITE, 'not_found', 'illegal_state', 'dependency_unavailable'),
    202: { description: 'Sent for approval.', content: json(AdminApprovalAcceptedSchema) },
  },
});

export const adminNetworkWafRoute = createRoute({
  ...base,
  tags: ['Admin network: WAF'],
  [ADMIN_PERMISSION_EXTENSION]: 'network.read',
  method: 'get',
  path: '/network/waf',
  summary: 'The WAF page: Cloudflare status, edge events and IP rule drift',
  description:
    'MOD-17-API-06 (P-1120). Cloudflare’s zone plan, settings, rules and usage, read at most once a minute (kept in Redis `edge:waf:status`); when Cloudflare cannot be reached the answer is still 200, with the last known status and its time (`last_known`) or `unknown` (rule 18). The edge events of the last 24 hours by rule and the IP rules’ drift against Cloudflare come from our own database, so they show whether or not Cloudflare answers. Read only: nothing is changed at Cloudflare (rule 16). Not audited.',
  responses: {
    ...problemResponses(...READ, 'dependency_unavailable'),
    200: { description: 'The WAF page.', content: json(AdminNetworkWafSchema) },
  },
});
