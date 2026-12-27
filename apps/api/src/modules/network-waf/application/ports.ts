import type { AdminNetworkWaf } from '@1minitman/contracts';

// The WAF page's port to Cloudflare (MOD-17-API-06, P-1120; TRX-894). It reads, and has no method
// that changes anything (rule 16): the API never writes at Cloudflare. The real adapter (behind
// MOD-17-OPS-01's token) will send only GET requests under the zone; until then a placeholder stands
// in (infrastructure/placeholder-waf.ts).
//
// Future configuration, names only: the token `CLOUDFLARE_API_TOKEN` is a Railway sealed variable,
// referenced from `vendor_settings` (`cloudflare`, its `secret_ref`); the zone is
// `vendor_settings.cloudflare.zone_id` (settings, not a secret).

/** What Cloudflare says about the zone: plan, settings, rules and their usage. */
export interface WafSnapshot {
  plan: string;
  settings: { key: string; value: string }[];
  rules: AdminNetworkWaf['rules'];
  usage: AdminNetworkWaf['usage'];
}

export interface WafReader {
  /** The zone's WAF status. Throws WafUnavailableError when Cloudflare cannot be read. */
  wafStatus(signal?: AbortSignal): Promise<WafSnapshot>;
}

/**
 * Cloudflare cannot be read now: unreachable, timed out, refused or not configured. The message
 * is the kind only, never Cloudflare's own text.
 */
export class WafUnavailableError extends Error {
  override readonly name = 'WafUnavailableError';
  constructor(readonly kind: 'unreachable' | 'timeout' | 'not_configured' | 'server') {
    super(`Cloudflare WAF status unavailable: ${kind}`);
  }
}

/** The last status Cloudflare gave (Redis `edge:waf:status`, TRX-053; no expiry). */
export interface StoredWafStatus {
  fetched_at: string;
  snapshot: WafSnapshot;
}

/** The page's own reads from PostgreSQL (infrastructure/waf-store.ts). */
export interface WafStore {
  events24h(): Promise<AdminNetworkWaf['events_24h']>;
  sync(): Promise<AdminNetworkWaf['sync']>;
}

export interface WafStatusCache {
  get(): Promise<StoredWafStatus | null>;
  set(value: StoredWafStatus): Promise<void>;
}
