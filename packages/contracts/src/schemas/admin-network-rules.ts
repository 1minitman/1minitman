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

/**
 * The lists the sync job (MOD-17-WRK-01, P-1120) pushes to Cloudflare's IP Access Rules, with the
 * mode each becomes. Only live rules of scope `all` go to the edge; every other rule is "API only"
 * (GAP-MOD17-05). Deny rules only (coordinator ruling, 27 Dec 2026): a Cloudflare whitelist would
 * bypass the WAF for the range, so allow rules stay API-level.
 */
export const CLOUDFLARE_PUSHED_LISTS = { deny: 'block' } as const satisfies Partial<
  Record<(typeof IP_RULE_LISTS)[number], string>
>;
export type CloudflarePushedList = keyof typeof CLOUDFLARE_PUSHED_LISTS;

/** Whether a rule of this list and scope is copied to Cloudflare (when live). */
export const pushedToCloudflare = (list: string, scope: string): boolean =>
  scope === 'all' && Object.hasOwn(CLOUDFLARE_PUSHED_LISTS, list);

/**
 * The network sizes Cloudflare's IP Access Rules accept: a single address, or an IPv4 /16 or /24,
 * or an IPv6 /32, /48 or /64 (https://developers.cloudflare.com/waf/tools/ip-access-rules/parameters/,
 * "IP address" and "IP range", read 27 Dec 2026). A rule pushed to Cloudflare must be one of them
 * (coordinator ruling, 27 Dec 2026): the API refuses any other size when the rule is asked.
 */
export const CLOUDFLARE_IP_PREFIXES = { v4: [32, 24, 16], v6: [128, 64, 48, 32] } as const;

/** The family and prefix length of a CIDR (`a.b.c.d/n` or IPv6 `…/n`; no prefix: a host), or null. */
export const cidrPrefix = (cidr: string): { family: 'v4' | 'v6'; length: number } | null => {
  const [address = '', bits, extra] = cidr.trim().split('/');
  if (extra !== undefined || address === '') return null;
  const family = address.includes(':') ? 'v6' : address.includes('.') ? 'v4' : null;
  if (!family) return null;
  if (bits === undefined) return { family, length: family === 'v4' ? 32 : 128 };
  if (!/^[0-9]{1,3}$/.test(bits)) return null;
  const length = Number(bits);
  return length <= (family === 'v4' ? 32 : 128) ? { family, length } : null;
};

/** Whether Cloudflare's IP Access Rules take a network of this size (CLOUDFLARE_IP_PREFIXES). */
export const cloudflareAcceptsCidr = (cidr: string): boolean => {
  const prefix = cidrPrefix(cidr);
  return (
    prefix !== null &&
    (CLOUDFLARE_IP_PREFIXES[prefix.family] as readonly number[]).includes(prefix.length)
  );
};

/** The sizes in words, for a refusal: "IPv4 /32, /24 or /16; IPv6 /128, /64, /48 or /32". */
export const CLOUDFLARE_IP_PREFIXES_TEXT = (['v4', 'v6'] as const)
  .map((family) => {
    const sizes = CLOUDFLARE_IP_PREFIXES[family].map((n) => `/${n}`);
    return `IP${family} ${sizes.slice(0, -1).join(', ')} or ${sizes[sizes.length - 1]}`;
  })
  .join('; ');

/**
 * Where a rule stands with Cloudflare (GAP-MOD17-05): `api_only` for a rule that is never pushed
 * (another scope, or an allow rule); `in_sync` when Cloudflare holds what the rule says (a live
 * rule there, an ended one gone); `pending` while the sync job has yet to do so; `error` when its
 * last attempt failed (`sync_error` holds the code).
 */
export const IP_RULE_SYNC_STATES = ['in_sync', 'pending', 'error', 'api_only'] as const;
export const IpRuleSyncStateSchema = z.enum(IP_RULE_SYNC_STATES);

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
    /** P-1120: where the rule stands with Cloudflare, so the console need not work it out. */
    sync_state: IpRuleSyncStateSchema,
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

// ---- the WAF page (MOD-17-API-06, P-1120) ---------------------------------------------------------

const instant = z.iso.datetime({ offset: true });

/**
 * `live`: Cloudflare answered within the last minute; `last_known`: it cannot be reached now, so
 * the last answer is shown with its time (rule 18); `unknown`: it has never answered.
 */
export const WAF_STATUSES = ['live', 'last_known', 'unknown'] as const;
export const WAF_RULE_KINDS = ['managed', 'custom', 'rate'] as const;
/** A drift entry: a rule not yet at Cloudflare, one whose last attempt failed, or an ended one still there. */
export const WAF_DRIFT_KINDS = ['pending', 'error', 'removal_pending'] as const;

export const AdminNetworkWafSchema = z
  .object({
    status: z.enum(WAF_STATUSES),
    /** When Cloudflare last answered; null when it never has. */
    checked_at: instant.nullable(),
    zone: z
      .object({
        plan: z.string(),
        settings: z.array(z.object({ key: z.string(), value: z.string() })),
      })
      .nullable(),
    rules: z.array(
      z.object({
        kind: z.enum(WAF_RULE_KINDS),
        id: z.string(),
        name: z.string(),
        enabled: z.boolean(),
        action: z.string(),
      }),
    ),
    usage: z.array(
      z.object({ kind: z.enum(WAF_RULE_KINDS), used: z.number().int(), limit: z.number().int() }),
    ),
    /** Imported edge events of the last 24 hours, by rule (`edge_security_events`). */
    events_24h: z.array(
      z.object({
        rule_id: z.string(),
        rule_name: z.string().nullable(),
        blocked: z.number().int(),
        challenged: z.number().int(),
        logged: z.number().int(),
      }),
    ),
    /** The IP rules against Cloudflare, read from our own database whether or not it answers. */
    sync: z.object({
      state: z.enum(['in_sync', 'drift']),
      drift_count: z.number().int(),
      last_synced_at: instant.nullable(),
      /** Live rules never pushed: another scope than `all`, or an allow rule. Not drift. */
      api_only_count: z.number().int(),
      /** The newest drift entries first, at most 100. */
      entries: z.array(
        z.object({
          rule_id: z.uuid(),
          cidr: z.string(),
          list: IpRuleListSchema,
          kind: z.enum(WAF_DRIFT_KINDS),
          since: instant,
          sync_error: z.string().nullable(),
        }),
      ),
    }),
  })
  .openapi('AdminNetworkWaf');
export type AdminNetworkWaf = z.infer<typeof AdminNetworkWafSchema>;
