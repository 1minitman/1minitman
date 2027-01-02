import type { AdminNetworkEdgeTrafficQuery } from '@1minitman/contracts';

// The edge traffic read's port to Cloudflare (GAP-MOD17-02, P-1474; TRX-089: live, no history).
// It reads and has no method that changes anything (rule 16). The real adapter (behind
// MOD-17-OPS-01's token, with analytics read scope) will query the zone's traffic analytics with
// GET requests only; until then a placeholder stands in (infrastructure/placeholder-edge.ts).

/** One of Cloudflare's groups, as it gives it: a country code, a status code or a raw path. */
export interface RawEdgeRow {
  value: string;
  requests: number;
  bytes: number;
}

export interface EdgeTrafficAnswer {
  /** True for the placeholder's fixed sample: never real traffic. */
  sample: boolean;
  rows: RawEdgeRow[];
}

export interface EdgeTrafficRequest {
  from: Date;
  to: Date;
  groupBy: AdminNetworkEdgeTrafficQuery['group_by'];
}

export interface EdgeTrafficReader {
  /** The zone's traffic. Throws EdgeTrafficUnavailableError when Cloudflare cannot be read. */
  edgeTraffic(request: EdgeTrafficRequest, signal?: AbortSignal): Promise<EdgeTrafficAnswer>;
}

/**
 * Cloudflare cannot be read now: unreachable, timed out, refused or not configured. The message
 * is the kind only, never Cloudflare's own text.
 */
export class EdgeTrafficUnavailableError extends Error {
  override readonly name = 'EdgeTrafficUnavailableError';
  constructor(readonly kind: 'unreachable' | 'timeout' | 'not_configured' | 'server') {
    super(`Cloudflare edge traffic unavailable: ${kind}`);
  }
}
