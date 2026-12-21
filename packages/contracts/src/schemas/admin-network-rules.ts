import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, CursorQuerySchema } from './pagination';

// IP allow and deny rules on `/admin/v1` (MOD-17-API-04, P-0773; TRX-548; MOD-17 plan §3.1
// `ip_access_rules`, §4.1, §4.3 rules 1–5 and 9; [ADM A32]; coordinator rulings of 21 Dec 2026).
// Every change is an approval request under `security.ip_lists`; `challenge` is not a type here
// (GAP-MOD17-01, TRX-089).

/** `list_kind_t` [SQL]. */
export const IP_RULE_LISTS = ['allow', 'deny'] as const;
export const IpRuleListSchema = z.enum(IP_RULE_LISTS);

/** The `ip_access_rules.scope` CHECK [SQL]: `admin` is MOD-01's check; the others MOD-17's. */
export const IP_RULE_SCOPES = ['admin', 'api', 'webhooks', 'all'] as const;
export const IpRuleScopeSchema = z.enum(IP_RULE_SCOPES);

/** live: in force; expired: past `expires_at`; removed: `removed_at` set (rule 4). */
export const IP_RULE_STATES = ['live', 'expired', 'removed'] as const;
export const IpRuleStateSchema = z.enum(IP_RULE_STATES);

/** Rule 3 (`ip_deny_expiry_chk`): a deny rule expires no later than 90 days after creation. */
export const IP_DENY_MAX_DAYS = 90;

const cidrText = z.string().trim().min(2).max(64).openapi({
  description: 'A canonical network in CIDR form (`198.51.100.0/24`, `2001:db8::/48`).',
});

export const AdminIpRuleSchema = z
  .object({
    id: z.uuid(),
    cidr: z.string(),
    list: IpRuleListSchema,
    scope: IpRuleScopeSchema,
    label: z.string().nullable(),
    reason: z.string(),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
    state: IpRuleStateSchema,
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    removed_at: z.iso.datetime({ offset: true }).nullable(),
    approval_id: z.uuid().nullable(),
    detection_id: z.uuid().nullable(),
    synced_at: z.iso.datetime({ offset: true }).nullable(),
    sync_error: z.string().nullable(),
  })
  .openapi('AdminIpRule');

export type AdminIpRule = z.infer<typeof AdminIpRuleSchema>;

export const AdminIpRulePageSchema = cursorPage(AdminIpRuleSchema).openapi('AdminIpRulePage');
export type AdminIpRulePage = z.infer<typeof AdminIpRulePageSchema>;

export const AdminIpRuleListQuerySchema = z
  .object({
    ...CursorQuerySchema.shape,
    list: IpRuleListSchema.optional(),
    scope: IpRuleScopeSchema.optional(),
    state: IpRuleStateSchema.optional(),
    /** Rules whose network contains this address. */
    contains: z.union([z.ipv4(), z.ipv6()]).optional(),
  })
  .openapi('AdminIpRuleListQuery');

export const AdminIpRuleIdParamsSchema = z.object({ id: z.uuid() }).openapi('AdminIpRuleIdParams');

/** Rule 9: the canonical CIDR typed again when the change would lock every super admin out. */
const confirmLockout = z.string().max(64).optional().openapi({
  description:
    'Rule 9: required, equal to the rule’s canonical CIDR, when the change would leave no live super-admin session able to reach the console; otherwise 422 with field code `self_lockout`.',
});

export const AdminIpRuleCreateSchema = z
  .strictObject({
    cidr: cidrText,
    list: IpRuleListSchema,
    scope: IpRuleScopeSchema,
    label: z.string().trim().min(1).max(60).optional(),
    reason: AdminReasonSchema,
    /** Required for a deny rule, within 90 days (rule 3); optional for an allow rule. */
    expires_at: z.iso.datetime({ offset: true }).optional(),
    confirm_lockout: confirmLockout,
    approver_id: z.uuid().optional(),
  })
  .openapi('AdminIpRuleCreate');

export const AdminIpRulePatchSchema = z
  .strictObject({
    reason: AdminReasonSchema,
    expires_at: z.iso.datetime({ offset: true }).optional(),
    label: z.string().trim().min(1).max(60).optional(),
    /** Removes the rule (rule 5: a live deny rule may be removed, with approval). */
    remove: z.literal(true).optional(),
    confirm_lockout: confirmLockout,
    approver_id: z.uuid().optional(),
  })
  .refine((b) => b.remove === true || b.expires_at !== undefined || b.label !== undefined, {
    message: 'Change the expiry or the label, or remove the rule',
    path: ['remove'],
  })
  .refine((b) => b.remove !== true || (b.expires_at === undefined && b.label === undefined), {
    message: 'Removing changes nothing else',
    path: ['remove'],
  })
  .openapi('AdminIpRulePatch');
