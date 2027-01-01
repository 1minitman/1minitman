/*
 * Every console route a bell notice links to (`admin_notifications.link`, AdminNotification.link;
 * P-1105, TRX-879). The API and the worker write a notice's link only from here, so one test
 * (apps/worker/src/platform/admin-notice-links.test.ts) can check each against the admin
 * console's route tree. A link is a plain path: the bell hands it to the router as `to`, so no
 * query string or fragment. Break-glass's link stays in packages/db (`breakGlassLink`), which
 * does not depend on this package; the test checks it too, and the links SQL functions in
 * migrations write.
 */

export const ADMIN_NOTICE_LINKS = {
  /** `approval.requested`, `approval.decided`: the request (A06). */
  approval: (id: string) => `/access/approvals/${id}`,
  /** `chain.broken`: the latest chain verification (A07c). */
  auditChain: () => '/access/audit/chain',
  /** `billing.role_drift`: members whose cached role differs from their grants (A19). */
  roleDrift: () => '/revenue/drift',
  /** `billing.chargeback_unmatched`: the disputes list. */
  disputes: () => '/revenue/disputes',
  /** `billing.dispute_due`: the dispute. */
  dispute: (id: string) => `/revenue/disputes/${id}`,
  /** `case.assigned`, `case.decided`, an urgent report with a case: the case. */
  case: (id: string) => `/safety/cases/${id}`,
  /** An urgent report with no case yet: the reports queue. */
  reports: () => '/safety/reports',
  /** `config.changed` for a flag: the flag. */
  flag: (key: string) => `/platform/flags/${key}`,
  /** `config.changed` for a remote config key: the remote config page (no per-key route). */
  remoteConfig: () => '/platform/remote-config',
  /** `config.changed` for a rate limit: the rate limits page (no per-key route). */
  rateLimits: () => '/platform/rate-limits',
  /**
   * `config.changed` for a vendor, `vendor.degraded`, `notifications.failure_rate` (P-1099): the
   * vendors page (no per-vendor route).
   */
  vendors: () => '/platform/vendors',
  /** `config.changed` for a country or a city. */
  markets: () => '/platform/markets',
  /** `i18n.publish` news: the translations list. */
  translations: () => '/comms/translations',
  /**
   * `slo.burn`, `api.error_spike` (P-1089), `api.latency` (P-1099): the console overview (the API's
   * health and readiness). Follow-up: repoint all three at the network page, A32 (MOD-17-ADM-01),
   * once it exists. `badge.sla_at_risk` (P-1099) too, until the application page of the badge
   * review desk exists. Follow-up: repoint it at A12 (MOD-06-ADM-01) once it exists.
   */
  overview: () => '/overview',
  /** `security.mfa_gap` (P-1089): the admin without a confirmed MFA factor (A03). */
  admin: (id: string) => `/access/admins/${id}`,
  /**
   * `db.default_partition`, `safety.checkin_escalate_stale` (P-1089): the Jobs page (A31), where
   * `partitions.ensure` and `checkin.escalate` are run and switched. `job.failed` (P-1316): the
   * same page, with the job's last error. `media.deletes_failing` (P-1394): the same page, where
   * `retention.purge` retries the listed deletes.
   */
  jobs: () => '/platform/jobs',
  /** `webhooks.signature_spike` (P-1099): the webhook health page (A31i). */
  webhooks: () => '/platform/webhooks',
  /** `security.alert` to the admin it names: their own security page. */
  ownSecurity: () => '/account/security',
  /** `security.alert` to the admins who manage sessions. */
  sessions: () => '/access/sessions',
  // Pages not built yet (the console's catch-all placeholder serves them today; the test lists
  // them as pending and fails once the page exists, so the entry is then checked like the rest).
  /** `escalation.created`: the escalation (safety desk, A15). */
  escalation: (id: string) => `/safety/escalations/${id}`,
  /** A trusted contact not reached: the escalations desk (A15). */
  escalations: () => '/safety/escalations',
  /** `security.alert` from detection rules: the network page (A32). */
  detections: () => '/network/detections',
  /** `legal_hold.review`: the hold (privacy, A36). */
  legalHold: (id: string) => `/privacy/legal-holds/${id}`,
} as const satisfies Record<string, (id: string) => string>;

export type AdminNoticeLinkKey = keyof typeof ADMIN_NOTICE_LINKS;
