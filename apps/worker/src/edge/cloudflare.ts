import { cidrPrefix, cloudflareAcceptsCidr } from '@1minitman/contracts';

// The worker's port to Cloudflare's IP Access Rules (MOD-17-WRK-01, P-1120; TRX-894; rule 16). It
// has three methods and no other: list our rules, create one, delete one of ours. No general
// request method exists, so nothing but IP Access Rules can be changed through it. The real adapter
// (MOD-17-OPS-01) will send only GET under the zone and POST or DELETE on
// `/zones/:zone/firewall/access_rules/rules[/:id]`; the token's scope is a second layer.
//
// Future configuration, names only: the token `CLOUDFLARE_API_TOKEN`, a Railway sealed variable
// referenced from `vendor_settings` (`cloudflare`, its `secret_ref`); the zone
// `vendor_settings.cloudflare.zone_id` (settings, not a secret).
//
// Our rules carry the note `1mm:ip_rule:<rule id>`; a rule without it is never deleted or changed.

/** Cloudflare's targets for an IP Access Rule: a single IPv4 or IPv6 address, or a range. */
export type EdgeTarget = 'ip' | 'ip6' | 'ip_range';

/** An IP Access Rule at Cloudflare, as listed. */
export interface EdgeIpRule {
  id: string;
  mode: string;
  target: EdgeTarget;
  value: string;
  note: string;
}

export interface EdgeIpRuleCreate {
  /** Our rule's id: the note tags the edge rule with it. */
  ruleId: string;
  cidr: string;
  mode: 'block';
}

export interface IpAccessRulesPort {
  /** The IP Access Rules we own (tagged), and no others. */
  listIpAccessRules(signal?: AbortSignal): Promise<EdgeIpRule[]>;
  createIpAccessRule(rule: EdgeIpRuleCreate, signal?: AbortSignal): Promise<{ id: string }>;
  /** Refuses with `not_owned` unless the rule's note carries our tag. Gone already: no error. */
  deleteIpAccessRule(rule: EdgeIpRule, signal?: AbortSignal): Promise<void>;
}

/** The port's methods, exactly (rule 16: none changes anything but IP Access Rules). */
export const IP_ACCESS_PORT_METHODS = [
  'listIpAccessRules',
  'createIpAccessRule',
  'deleteIpAccessRule',
] as const satisfies readonly (keyof IpAccessRulesPort)[];

/** Cloudflare cannot be reached or did not answer usefully; retried on the next run. */
export class CloudflareUnavailableError extends Error {
  override readonly name = 'CloudflareUnavailableError';
  constructor(
    readonly kind: 'unreachable' | 'timeout' | 'rate_limited' | 'server',
    readonly retryAfterSeconds?: number,
  ) {
    super(`Cloudflare unavailable: ${kind}`);
  }
}

/** Cloudflare refused the call; the code only, never its message (which can quote addresses). */
export class CloudflareRefusedError extends Error {
  override readonly name = 'CloudflareRefusedError';
  constructor(
    readonly code: 'duplicate' | 'limit_reached' | 'invalid_target' | 'unauthorized' | 'not_owned',
  ) {
    super(`Cloudflare refused: ${code}`);
  }
}

/** The PLACEHOLDER port in production: no Cloudflare is configured (MOD-17-OPS-01). */
export class CloudflarePlaceholderError extends Error {
  override readonly name = 'CloudflarePlaceholderError';
  constructor() {
    super(
      'Cloudflare is not configured: the IP Access Rules port is a placeholder (MOD-17-OPS-01)',
    );
  }
}

export const OWNED_NOTE_PREFIX = '1mm:ip_rule:';
export const ownedNote = (ruleId: string) => `${OWNED_NOTE_PREFIX}${ruleId}`;
export const isOwnedNote = (note: string | null | undefined): note is string =>
  typeof note === 'string' && note.startsWith(OWNED_NOTE_PREFIX);
/** Our rule's id in a tagged note, or null for a rule that is not ours. */
export const ruleIdOfNote = (note: string | null | undefined): string | null =>
  isOwnedNote(note) ? note.slice(OWNED_NOTE_PREFIX.length) : null;

/**
 * The Cloudflare target of a canonical CIDR, or null for a size its IP Access Rules do not take
 * (CLOUDFLARE_IP_PREFIXES): a single address is `ip` or `ip6` with the bare address; a range is
 * `ip_range` in CIDR form.
 */
export const edgeTargetOf = (cidr: string): { target: EdgeTarget; value: string } | null => {
  const prefix = cidrPrefix(cidr);
  if (!prefix || !cloudflareAcceptsCidr(cidr)) return null;
  const address = cidr.split('/')[0]!;
  if (prefix.length === (prefix.family === 'v4' ? 32 : 128)) {
    return { target: prefix.family === 'v4' ? 'ip' : 'ip6', value: address };
  }
  return { target: 'ip_range', value: `${address}/${prefix.length}` };
};
