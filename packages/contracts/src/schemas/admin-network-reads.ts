import { z } from '@hono/zod-openapi';
import { cursorPage, CursorQuerySchema } from './pagination';

// The network reads on `/admin/v1` (MOD-17-API-03a, P-0844; TRX-618; MOD-17 plan §3.2, §4.1, rule
// 10; [ADM A32]): the route rollups (Live tiles, Aggregates by endpoint, country, platform and status
// class), the sampled requests (Live, drill-down by prefix) and the top lists by IP prefix, ASN,
// country, route and user-agent family. All need `network.read`; reads are not audited. A range is
// at most `network.max_range_days` wide (remote config, migration 0243), else 422. Samples and IP
// rollups hold network prefixes only, never an address or a member id (rule 10).

const instant = z.iso.datetime({ offset: true });

/** The `api_request_rollups.status_class` CHECK [SQL]. */
export const STATUS_CLASSES = [1, 2, 3, 4, 5] as const;
const StatusClassSchema = z.coerce.number().pipe(z.literal(STATUS_CLASSES));
const CountrySchema = z.string().regex(/^[A-Z]{2}$/);

const RangeQuerySchema = z.object({
  from: instant.openapi({ description: 'Start of the range, inclusive.' }),
  to: instant.openapi({ description: 'End of the range, exclusive; after `from`.' }),
});

const RouteFiltersSchema = z.object({
  route_key: z.string().min(1).max(200).optional(),
  platform: z.string().min(1).max(40).optional(),
  country: CountrySchema.optional(),
  status_class: StatusClassSchema.optional(),
});

/** How rollup rows are grouped besides time; `none` is the time series alone. */
export const ROLLUP_GROUPS = ['none', 'route', 'country', 'platform', 'status_class'] as const;
export const RollupGroupSchema = z.enum(ROLLUP_GROUPS);

/** The bucket a range is read at (plan §3.2): minutes up to 24 hours, hours up to 7 days, then days. */
export const ROLLUP_BUCKETS = ['minute', 'hour', 'day'] as const;

export const AdminNetworkRollupQuerySchema = RangeQuerySchema.extend(RouteFiltersSchema.shape)
  .extend({ group_by: RollupGroupSchema.default('none') })
  .openapi('AdminNetworkRollupQuery');
export type AdminNetworkRollupQuery = z.infer<typeof AdminNetworkRollupQuerySchema>;

const LATENCY_NOTE =
  'Merged over minutes and groups: `p50_ms` is the requests-weighted mean of the minute medians (an approximation), `p95_ms` and `p99_ms` the highest minute value; none is an exact percentile of the range.';

const RollupFiguresSchema = z.object({
  requests: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  rate_limited: z.number().int().nonnegative(),
  p50_ms: z.number().int().nullable(),
  p95_ms: z.number().int().nullable(),
  p99_ms: z.number().int().nullable(),
});

export const AdminNetworkRollupPointSchema = RollupFiguresSchema.extend({
  bucket_start: instant,
  /** The group's value (a route key, country, platform or status class); null when `group_by` is `none`. */
  group: z.string().nullable(),
}).openapi('AdminNetworkRollupPoint', { description: LATENCY_NOTE });

export const AdminNetworkRollupTotalSchema = RollupFiguresSchema.extend({
  group: z.string().nullable(),
}).openapi('AdminNetworkRollupTotal', { description: LATENCY_NOTE });

export const AdminNetworkRollupsSchema = z
  .object({
    from: instant,
    to: instant,
    bucket: z.enum(ROLLUP_BUCKETS),
    group_by: RollupGroupSchema,
    /** Oldest first, then by group. */
    series: z.array(AdminNetworkRollupPointSchema),
    /** One row per group over the whole range (one row when `group_by` is `none`), busiest first. */
    totals: z.array(AdminNetworkRollupTotalSchema),
  })
  .openapi('AdminNetworkRollups');
export type AdminNetworkRollups = z.infer<typeof AdminNetworkRollupsSchema>;

export const AdminNetworkSampleQuerySchema = CursorQuerySchema.extend(RangeQuerySchema.shape)
  .extend(RouteFiltersSchema.shape)
  .extend({
    ip_prefix: z
      .string()
      .max(50)
      .optional()
      .openapi({ description: 'A /24 (IPv4) or /48 (IPv6) prefix, as A17 links to it.' }),
  })
  .openapi('AdminNetworkSampleQuery');
export type AdminNetworkSampleQuery = z.infer<typeof AdminNetworkSampleQuerySchema>;

export const AdminNetworkSampleSchema = z
  .object({
    at: instant,
    method: z.string(),
    route_key: z.string(),
    status: z.number().int(),
    latency_ms: z.number().int(),
    platform: z.string().nullable(),
    app_version: z.string().nullable(),
    /** Prefix only (rule 10). */
    ip_prefix: z.string().nullable(),
    error_code: z.string().nullable(),
    country: z.string().nullable(),
    asn: z.number().int().nullable(),
    user_agent_family: z.string().nullable(),
  })
  .openapi('AdminNetworkSample');
export type AdminNetworkSample = z.infer<typeof AdminNetworkSampleSchema>;

export const AdminNetworkSamplePageSchema =
  cursorPage(AdminNetworkSampleSchema).openapi('AdminNetworkSamplePage');
export type AdminNetworkSamplePage = z.infer<typeof AdminNetworkSamplePageSchema>;

/** The `top` dimensions, each a column of `api_request_ip_rollups`. */
export const TOP_DIMENSIONS = ['ip_prefix', 'asn', 'country', 'route', 'user_agent'] as const;
export const TopDimensionSchema = z.enum(TOP_DIMENSIONS);

/** How many rows a top list holds (coordinator, 22 Dec 2026). */
export const NETWORK_TOP_N = 20;

export const AdminNetworkTopQuerySchema = RangeQuerySchema.extend({
  dimension: TopDimensionSchema,
}).openapi('AdminNetworkTopQuery');
export type AdminNetworkTopQuery = z.infer<typeof AdminNetworkTopQuerySchema>;

export const AdminNetworkRiskSchema = z
  .object({
    /** Addresses of `risk_ips` inside the prefix, or with the ASN. */
    risky_ips: z.number().int().nonnegative(),
    max_risk_score: z.number().min(0).max(1).nullable(),
    any_vpn: z.boolean(),
    any_hosting: z.boolean(),
  })
  .openapi('AdminNetworkRisk');

export const AdminNetworkTopItemSchema = z
  .object({
    /** The dimension's value: a prefix, an ASN, a country, a route key or a user-agent family. */
    key: z.string(),
    requests: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    rate_limited: z.number().int().nonnegative(),
    status_4xx: z.number().int().nonnegative(),
    status_5xx: z.number().int().nonnegative(),
    bytes_out: z.number().int().nonnegative(),
    /** `risk_ips` enrichment for `ip_prefix` and `asn`; null for the other dimensions. */
    risk: AdminNetworkRiskSchema.nullable(),
  })
  .openapi('AdminNetworkTopItem');

export const AdminNetworkTopSchema = z
  .object({
    from: instant,
    to: instant,
    dimension: TopDimensionSchema,
    /** At most `NETWORK_TOP_N` rows, most requests first. */
    items: z.array(AdminNetworkTopItemSchema),
  })
  .openapi('AdminNetworkTop');
export type AdminNetworkTop = z.infer<typeof AdminNetworkTopSchema>;

// Edge traffic (MOD-17 GAP-MOD17-02, P-1474; TRX-089: read live from Cloudflare, no history).

/** How Cloudflare's zone traffic is grouped. */
export const EDGE_TRAFFIC_GROUPS = ['country', 'status_class', 'path'] as const;
export const EdgeTrafficGroupSchema = z.enum(EDGE_TRAFFIC_GROUPS);
/** The most rows an answer holds; the rest are summed into `other`. */
export const EDGE_TRAFFIC_MAX_ROWS = 100;

export const AdminNetworkEdgeTrafficQuerySchema = RangeQuerySchema.extend({
  group_by: EdgeTrafficGroupSchema.default('country'),
}).openapi('AdminNetworkEdgeTrafficQuery');
export type AdminNetworkEdgeTrafficQuery = z.infer<typeof AdminNetworkEdgeTrafficQuerySchema>;

export const AdminNetworkEdgeTrafficRowSchema = z
  .object({
    /**
     * The group: an ISO 3166-1 alpha-2 country (`ZZ` when unknown), a status class `1`–`5`, or a
     * route template of ours (`/v1/members/:id`). A path that matches no route, and whatever falls
     * past the row limit, is `other`: never a raw path or query string.
     */
    key: z.string().min(1).max(300),
    requests: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
  })
  .openapi('AdminNetworkEdgeTrafficRow');

export const AdminNetworkEdgeTrafficSchema = z
  .object({
    /** When Cloudflare answered. */
    fetched_at: instant,
    group_by: EdgeTrafficGroupSchema,
    /** True when the rows are the placeholder's fixed sample, not real traffic (until MOD-17-OPS-01). */
    sample: z.boolean(),
    /** Most requests first, at most `EDGE_TRAFFIC_MAX_ROWS`. */
    rows: z.array(AdminNetworkEdgeTrafficRowSchema).max(EDGE_TRAFFIC_MAX_ROWS),
  })
  .openapi('AdminNetworkEdgeTraffic');
export type AdminNetworkEdgeTraffic = z.infer<typeof AdminNetworkEdgeTrafficSchema>;
