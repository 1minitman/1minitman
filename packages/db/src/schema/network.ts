import { sql } from 'drizzle-orm';
import {
  bigint,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { cidr, sha256Hash, TIMESTAMPTZ } from './types';

// Network and security operations (MOD-17-DB-01, P-0594; MOD-17 plan §3.1; A32 tables of migration
// 0001, the key of 0188). Constraints, indexes, foreign keys, triggers and partitions are owned by
// the SQL migrations; models carry only what queries need: names, types, nullability, defaults.
// Value lists mirror the CHECKs and enums of 0001. `security_incidents` is modelled in ./admin
// (MOD-01 opens incidents); its category list is here. No row-level security: the member API reads
// live IP rules and upserts the per-prefix rollups only (roles.sql); the rest is the admin API's
// and the worker's.
//
// IPs are prefixes only (/24 IPv4, /48 IPv6, by CHECK) on the samples, the per-prefix rollups and
// the edge events; user ids are hashed. `ip_access_rules.cidr` is a rule's range (PII: personal).

const uuidV7 = sql`uuid_v7()`;

/** Enum `list_kind_t` [SQL]: `challenge` was dropped for v1 (TRX-089, GAP-MOD17-01). */
export const LIST_KINDS = ['allow', 'deny'] as const;
export type ListKind = (typeof LIST_KINDS)[number];
export const listKind = pgEnum('list_kind_t', LIST_KINDS);

/** `ip_access_rules.scope` CHECK [SQL]. Only `all` is pushed to the edge (TRX-089, GAP-MOD17-05). */
export const IP_RULE_SCOPES = ['admin', 'api', 'webhooks', 'all'] as const;
export type IpRuleScope = (typeof IP_RULE_SCOPES)[number];

/** `api_request_rollups.method` CHECK [SQL]. */
export const ROLLUP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS'] as const;
export type RollupMethod = (typeof ROLLUP_METHODS)[number];

/** `edge_security_events.action` CHECK [SQL] (Cloudflare's actions, DDR B51). */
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

/**
 * The eight detection rules of the `security_detections` table comment and the seeded
 * `security.detect.<rule>` keys [SQL], [ADM App. D AD-41]. The column CHECK is only `^[a-z_]+$`.
 */
export const DETECTION_RULE_KEYS = [
  'credential_stuffing',
  'password_spraying',
  'otp_abuse',
  'signup_farming',
  'scraping',
  'webhook_forgery',
  'error_spike',
  'admin_attack',
] as const;
export type DetectionRuleKey = (typeof DETECTION_RULE_KEYS)[number];

/** `security_detections.subject_kind` CHECK [SQL]. */
export const DETECTION_SUBJECT_KINDS = [
  'ip_prefix',
  'asn',
  'identifier_hash',
  'user_hash',
  'destination_prefix',
] as const;
export type DetectionSubjectKind = (typeof DETECTION_SUBJECT_KINDS)[number];

/** `security_detections.status` CHECK [SQL]. `responded` needs its approval (CHECK; 0188 RESTRICT). */
export const DETECTION_STATUSES = ['open', 'responded', 'dismissed'] as const;
export type DetectionStatus = (typeof DETECTION_STATUSES)[number];

/** `security_incidents.category` CHECK [SQL] (DDR B50: the schema's ten win over the spec's seven). */
export const SECURITY_INCIDENT_CATEGORIES = [
  'account_takeover',
  'credential_stuffing',
  'password_spraying',
  'otp_abuse',
  'scraping',
  'data_breach',
  'scam_wave',
  'vendor_outage',
  'admin_access_abuse',
  'other',
] as const;
export type SecurityIncidentCategory = (typeof SECURITY_INCIDENT_CATEGORIES)[number];

/**
 * IP allow and deny rules (A03, A32). A deny rule expires within 90 days of creation
 * (`ip_deny_expiry_chk`); live rows (`removed_at IS NULL`) have a GiST index. `label` 1–60.
 * Synced to Cloudflare by `ip_rules.sync` (`cf_rule_id`, `synced_at`, `sync_error`). PII: personal.
 */
export const ipAccessRules = pgTable('ip_access_rules', {
  id: uuid().primaryKey().default(uuidV7),
  cidr: cidr().notNull(),
  list: listKind().notNull(),
  scope: text().$type<IpRuleScope>().notNull(),
  reason: text().notNull(),
  expiresAt: timestamp('expires_at', TIMESTAMPTZ),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  removedAt: timestamp('removed_at', TIMESTAMPTZ),
  label: text(),
  cfRuleId: text('cf_rule_id'),
  syncedAt: timestamp('synced_at', TIMESTAMPTZ),
  syncError: text('sync_error'),
  approvalId: uuid('approval_id'),
  detectionId: uuid('detection_id'),
});

/**
 * 1-minute buckets per route, method, status class (1–5), platform and country, written by
 * MOD-00's metrics flusher; read by A32. Partitioned monthly by `bucket_start`; 13 months. PII: none.
 */
export const apiRequestRollups = pgTable(
  'api_request_rollups',
  {
    bucketStart: timestamp('bucket_start', TIMESTAMPTZ).notNull(),
    routeKey: text('route_key').notNull(),
    method: text().$type<RollupMethod>().notNull(),
    statusClass: smallint('status_class').notNull(),
    platform: text().notNull().default('unknown'),
    country: text().notNull().default('ZZ'),
    requests: bigint({ mode: 'number' }).notNull(),
    errors: bigint({ mode: 'number' }).notNull().default(0),
    rateLimited: bigint('rate_limited', { mode: 'number' }).notNull().default(0),
    p50Ms: integer('p50_ms'),
    p95Ms: integer('p95_ms'),
    p99Ms: integer('p99_ms'),
    bytesIn: bigint('bytes_in', { mode: 'number' }).notNull().default(0),
    bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
  },
  (table) => [
    primaryKey({
      columns: [
        table.bucketStart,
        table.routeKey,
        table.method,
        table.statusClass,
        table.platform,
        table.country,
      ],
    }),
  ],
);

/**
 * Sampled requests (all 5xx, 1% of the rest), written by MOD-00's flusher; `asn`, `country`
 * (`^[A-Z]{2}$`, ZZ unknown) and `user_agent_family` (≤ 60) filled by MOD-17-API-01. Partitioned
 * monthly by `at`; 14 days. PII: pseudonymous.
 */
export const apiRequestSamples = pgTable(
  'api_request_samples',
  {
    id: bigint({ mode: 'number' })
      .notNull()
      .default(sql`nextval('api_request_samples_id_seq'::regclass)`),
    at: timestamp('at', TIMESTAMPTZ).notNull().defaultNow(),
    requestId: text('request_id').notNull(),
    routeKey: text('route_key').notNull(),
    method: text().notNull(),
    status: smallint().notNull(),
    latencyMs: integer('latency_ms').notNull(),
    userHash: sha256Hash('user_hash'),
    ipPrefix: cidr('ip_prefix'),
    platform: text(),
    appVersion: text('app_version'),
    errorCode: text('error_code'),
    asn: integer(),
    country: text(),
    userAgentFamily: text('user_agent_family'),
  },
  (table) => [primaryKey({ columns: [table.at, table.id] })],
);

/**
 * 1-minute buckets per IP prefix, ASN (0 unknown), country, route and user-agent family (DD §13A,
 * DDR B54), upserted on the primary key by the flusher (MOD-17-API-01). Partitioned monthly by
 * `bucket_start`; `ip_rollups.purge` keeps 30 days. PII: pseudonymous.
 */
export const apiRequestIpRollups = pgTable(
  'api_request_ip_rollups',
  {
    bucketStart: timestamp('bucket_start', TIMESTAMPTZ).notNull(),
    ipPrefix: cidr('ip_prefix').notNull(),
    asn: integer().notNull().default(0),
    country: text().notNull().default('ZZ'),
    routeKey: text('route_key').notNull(),
    userAgentFamily: text('user_agent_family').notNull().default('unknown'),
    requests: bigint({ mode: 'number' }).notNull(),
    errors: bigint({ mode: 'number' }).notNull().default(0),
    rateLimited: bigint('rate_limited', { mode: 'number' }).notNull().default(0),
    status4xx: bigint('status_4xx', { mode: 'number' }).notNull().default(0),
    status5xx: bigint('status_5xx', { mode: 'number' }).notNull().default(0),
    p50Ms: integer('p50_ms'),
    p95Ms: integer('p95_ms'),
    p99Ms: integer('p99_ms'),
    bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
  },
  (table) => [
    primaryKey({
      columns: [
        table.bucketStart,
        table.ipPrefix,
        table.asn,
        table.country,
        table.routeKey,
        table.userAgentFamily,
      ],
    }),
  ],
);

/**
 * Cloudflare WAF and security events imported every 15 minutes by `edge.import` (DDR B51). The id
 * is an identity column: insert through the parent. Partitioned monthly by `occurred_at`; 90 days.
 * PII: pseudonymous: `ip_prefix` is a /24 or /48 only (0330's CHECK). An event is stored once
 * (`ray_id`, unique with `occurred_at`).
 */
export const edgeSecurityEvents = pgTable(
  'edge_security_events',
  {
    id: bigint({ mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    occurredAt: timestamp('occurred_at', TIMESTAMPTZ).notNull(),
    /** Cloudflare's request id; unique with `occurred_at` (`uq_edge_events_ray`, 0330, P-1121). */
    rayId: text('ray_id'),
    ruleId: text('rule_id').notNull(),
    ruleName: text('rule_name'),
    action: text().$type<EdgeEventAction>().notNull(),
    ipPrefix: cidr('ip_prefix'),
    asn: integer(),
    country: text(),
    userAgentFamily: text('user_agent_family'),
    host: text(),
    path: text(),
    importedAt: timestamp('imported_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.occurredAt, table.id] })],
);

/**
 * Rule hits of `security.detect` (DD §13A), unique per rule, subject and window start
 * (`uq_detection_window`). `window_end` > `window_start`; anything but `open` needs `resolved_at`;
 * `responded` needs `response_approval_id`, which the approval's deletion cannot clear (0188,
 * RESTRICT). `evidence` is a JSON object. 13 months. PII: pseudonymous.
 */
export const securityDetections = pgTable('security_detections', {
  id: uuid().primaryKey().default(uuidV7),
  ruleKey: text('rule_key').notNull(),
  subjectKind: text('subject_kind').$type<DetectionSubjectKind>().notNull(),
  subjectValue: text('subject_value').notNull(),
  windowStart: timestamp('window_start', TIMESTAMPTZ).notNull(),
  windowEnd: timestamp('window_end', TIMESTAMPTZ).notNull(),
  evidence: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  status: text().$type<DetectionStatus>().notNull().default('open'),
  responseApprovalId: uuid('response_approval_id'),
  incidentId: uuid('incident_id'),
  resolvedBy: uuid('resolved_by'),
  resolvedAt: timestamp('resolved_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});
