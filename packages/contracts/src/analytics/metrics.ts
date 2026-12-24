/*
 * The metric registry (MOD-18 plan §3.5, ruling R17; MOD-18-API-03, P-0957, TRX-732). Each metric
 * the console shows has an id, the data path it is counted from, its unit, whether it counts
 * members (rule 12: a member count under 10 is suppressed) and an `i18n_strings` key holding its
 * definition, which `GET /admin/v1/analytics/definitions` serves, so the text under a tile or chart
 * and the query cannot drift. No tile or chart returns a value without a registered definition
 * (rule 17).
 *
 * The rows are the §3.5 metric registry and the A33 overview tiles of §3.2. OTP delivery success
 * has its data path since migration 0278 (P-0979); the receipts that fill it wait on the phone
 * sender (GAP-MOD03-36). Not here: the website measures (§3.5 gives no definition beyond "as
 * defined", [WEB §1.4]), the usability scorecard (A35's own summary) and the MRR tiles
 * (GAP-MOD10-114).
 */

export type MetricArea = 'growth' | 'matching' | 'safety' | 'queues' | 'revenue' | 'access';
export type MetricUnit = 'count' | 'rate' | 'usd_cents' | 'minutes';

export type MetricSource = {
  readonly id: string;
  readonly area: MetricArea;
  readonly unit: MetricUnit;
  /** Counts members, so 1–9 is shown as "<10" (rule 12). */
  readonly memberCount: boolean;
  /** The data path, as §3.5 or §3.2 states it. */
  readonly source: string;
};

export const METRICS = [
  // Growth (A33 row 2; A34 funnel and retention).
  {
    id: 'install',
    area: 'growth',
    unit: 'count',
    memberCount: false,
    source: 'store_installs_daily.installs',
  },
  { id: 'signup', area: 'growth', unit: 'count', memberCount: true, source: 'users.created_at' },
  {
    id: 'onboarded',
    area: 'growth',
    unit: 'count',
    memberCount: true,
    source: 'users.onboarding_completed_at',
  },
  { id: 'verified', area: 'growth', unit: 'count', memberCount: true, source: 'users.verified_at' },
  { id: 'first_match', area: 'growth', unit: 'count', memberCount: true, source: 'matches' },
  {
    id: 'first_intro',
    area: 'growth',
    unit: 'count',
    memberCount: true,
    source: 'intro_sessions.started_at',
  },
  { id: 'first_chat', area: 'growth', unit: 'count', memberCount: true, source: 'conversations' },
  { id: 'paid', area: 'growth', unit: 'count', memberCount: true, source: 'transactions' },
  {
    id: 'funnel_conversion',
    area: 'growth',
    unit: 'rate',
    memberCount: true,
    source: 'users, matches, intro_sessions, conversations, transactions',
  },
  { id: 'retention', area: 'growth', unit: 'rate', memberCount: true, source: 'analytics_events' },
  { id: 'dau', area: 'growth', unit: 'count', memberCount: true, source: 'analytics_events' },
  { id: 'mau', area: 'growth', unit: 'count', memberCount: true, source: 'analytics_events' },
  {
    id: 'signup_completion',
    area: 'growth',
    unit: 'rate',
    memberCount: false,
    source: 'users, store_installs_daily',
  },
  {
    id: 'badge_submitted_7d',
    area: 'growth',
    unit: 'rate',
    memberCount: true,
    source: 'badge_applications.submitted_at, users.created_at',
  },
  {
    id: 'badge_auto_decided',
    area: 'growth',
    unit: 'rate',
    memberCount: false,
    source: 'badge_applications.auto_decided',
  },
  {
    id: 'badge_decision_time',
    area: 'growth',
    unit: 'minutes',
    memberCount: false,
    source: 'badge_applications.decided_at, submitted_at',
  },
  {
    id: 'verified_to_premium_30d',
    area: 'growth',
    unit: 'rate',
    memberCount: true,
    source: 'transactions, users.verified_at',
  },
  {
    id: 'monthly_paid_retention',
    area: 'growth',
    unit: 'rate',
    memberCount: true,
    source: 'subscriptions',
  },
  {
    id: 'otp_delivery_success',
    area: 'growth',
    unit: 'rate',
    memberCount: false,
    source: 'otp_challenges.delivered_at, country',
  },
  // Matching (A33 row 2; A34 matching health).
  {
    id: 'matches',
    area: 'matching',
    unit: 'count',
    memberCount: false,
    source: "matches.kind = 'match'",
  },
  {
    id: 'maybe_matches',
    area: 'matching',
    unit: 'count',
    memberCount: false,
    source: "matches.kind = 'maybe'",
  },
  {
    id: 'intros_started',
    area: 'matching',
    unit: 'count',
    memberCount: false,
    source: 'intro_sessions.started_at',
  },
  {
    id: 'intros_completed',
    area: 'matching',
    unit: 'count',
    memberCount: false,
    source: 'intro_sessions.status',
  },
  { id: 'messages_sent', area: 'matching', unit: 'count', memberCount: false, source: 'messages' },
  {
    id: 'match_rate',
    area: 'matching',
    unit: 'rate',
    memberCount: false,
    source: 'matches, reactions',
  },
  { id: 'maybe_share', area: 'matching', unit: 'rate', memberCount: false, source: 'matches.kind' },
  {
    id: 'intro_start_rate',
    area: 'matching',
    unit: 'rate',
    memberCount: false,
    source: 'intro_sessions.started_at, matches',
  },
  {
    id: 'intro_completion',
    area: 'matching',
    unit: 'rate',
    memberCount: false,
    source: 'intro_sessions.status',
  },
  {
    id: 'keep_talking_rate',
    area: 'matching',
    unit: 'rate',
    memberCount: false,
    source: 'intro_sessions.outcome',
  },
  {
    id: 'expired_intro_rate',
    area: 'matching',
    unit: 'rate',
    memberCount: false,
    source: 'intro_sessions.outcome, matches',
  },
  // Safety (A34 safety).
  {
    id: 'reports_per_1000_active',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'reports, analytics_events',
  },
  {
    id: 'report_sla_compliance',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'reports.resolved_at, sla_due_at',
  },
  {
    id: 'under_1h_compliance',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'reports, moderation_actions.created_at',
  },
  {
    id: 'escalation_ack_time',
    area: 'safety',
    unit: 'minutes',
    memberCount: false,
    source: 'safety_escalations.acknowledged_at, created_at',
  },
  {
    id: 'blocks_per_1000_active',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'blocks, analytics_events',
  },
  {
    id: 'restriction_rate',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'account_restrictions, analytics_events',
  },
  {
    id: 'appeal_overturn_rate',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'appeals.status',
  },
  {
    id: 'fake_scam_reports_per_1000',
    area: 'safety',
    unit: 'rate',
    memberCount: false,
    source: 'reports.reason_key, analytics_events',
  },
  // Queues (A33 row 1), live.
  {
    id: 'verifications_pending',
    area: 'queues',
    unit: 'count',
    memberCount: false,
    source: 'badge_applications.status, sla_due_at',
  },
  {
    id: 'reports_open',
    area: 'queues',
    unit: 'count',
    memberCount: false,
    source: 'reports.status',
  },
  {
    id: 'moderation_sla',
    area: 'queues',
    unit: 'count',
    memberCount: false,
    source: 'mv_moderation_sla',
  },
  {
    id: 'escalations_open',
    area: 'queues',
    unit: 'count',
    memberCount: false,
    source: 'safety_escalations.status',
  },
  // Revenue (A33 row 3, global only, as A23 reads it).
  {
    id: 'gross_revenue',
    area: 'revenue',
    unit: 'usd_cents',
    memberCount: false,
    source: 'mv_revenue_daily.gross_usd_cents',
  },
  {
    id: 'black_badge_fees',
    area: 'revenue',
    unit: 'usd_cents',
    memberCount: false,
    source: 'mv_revenue_daily.gross_usd_cents',
  },
  {
    id: 'refunds',
    area: 'revenue',
    unit: 'usd_cents',
    memberCount: false,
    source: 'mv_revenue_daily.refunds_usd_cents',
  },
  {
    id: 'disputes_open',
    area: 'revenue',
    unit: 'count',
    memberCount: false,
    source: 'disputes.status',
  },
  // Access (A33).
  { id: 'role_drift', area: 'access', unit: 'count', memberCount: false, source: 'v_role_drift' },
  {
    id: 'approvals_waiting',
    area: 'access',
    unit: 'count',
    memberCount: false,
    source: 'admin_approvals',
  },
] as const satisfies readonly MetricSource[];

export type MetricId = (typeof METRICS)[number]['id'];

export const METRIC_IDS = METRICS.map((m) => m.id) as readonly MetricId[];

/** The `i18n_strings` key of a metric's definition. */
export const metricDefinitionKey = (id: MetricId): `admin.metric.${MetricId}` =>
  `admin.metric.${id}`;

/** Whether a tile or chart id is registered (rule 17). */
export const isMetricId = (id: string): id is MetricId =>
  (METRIC_IDS as readonly string[]).includes(id);
