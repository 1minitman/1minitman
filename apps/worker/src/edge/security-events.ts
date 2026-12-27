// The worker's read-only port to Cloudflare's security events (MOD-17-WRK-01, `edge.import`;
// P-1121, TRX-895). One method, a read: it changes nothing at Cloudflare, so it stays apart from
// the IP Access Rules write port (`./cloudflare.ts`, P-1120; rule 16). It fails with that port's
// errors: `CloudflareUnavailableError`, `CloudflareRefusedError`, `CloudflarePlaceholderError`.
//
// The real adapter (MOD-17-OPS-01) will read the zone's firewall events (GET only) with the same
// token and zone as the IP rules: `CLOUDFLARE_API_TOKEN`, `vendor_settings.cloudflare.zone_id`.
//
// An event comes as Cloudflare gives it, full address and user agent included: `edge.import`
// reduces it before anything is stored (a /24 or /48 prefix, a user-agent family, a path without
// its query), so this port is the only place a full address passes through.

/** The actions `edge_security_events.action` allows (its CHECK, migration 0001). */
export const EDGE_EVENT_ACTIONS = [
  'block',
  'challenge',
  'js_challenge',
  'managed_challenge',
  'log',
  'allow',
  'skip',
] as const;
export type EdgeEventAction = (typeof EDGE_EVENT_ACTIONS)[number];

/** One security event, as Cloudflare reports it. */
export interface EdgeSecurityEvent {
  /** Cloudflare's id of the request (its ray id): with `occurredAt`, one event. */
  rayId: string;
  occurredAt: Date;
  ruleId: string;
  ruleName?: string;
  /** Cloudflare's action; anything outside EDGE_EVENT_ACTIONS is skipped by the import. */
  action: string;
  clientIp?: string;
  asn?: number;
  country?: string;
  userAgent?: string;
  host?: string;
  /** The request path, possibly with a query string (the import drops it). */
  path?: string;
}

export interface SecurityEventsPage {
  events: EdgeSecurityEvent[];
  /** Present when more events of the same window follow. */
  next?: string;
}

export interface SecurityEventsQuery {
  /** Events strictly after this instant... */
  since: Date;
  /** ...and at or before this one. */
  until: Date;
  /** The page size. */
  limit: number;
  /** The `next` of the previous page of the same window. */
  cursor?: string;
}

export interface SecurityEventsPort {
  /** The window's events oldest first, a page at a time (`edge.import` resumes from what it stored). */
  listSecurityEvents(query: SecurityEventsQuery, signal?: AbortSignal): Promise<SecurityEventsPage>;
}

/** The port's methods, exactly: one read. */
export const SECURITY_EVENTS_PORT_METHODS = [
  'listSecurityEvents',
] as const satisfies readonly (keyof SecurityEventsPort)[];
