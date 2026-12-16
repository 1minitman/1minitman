import { INCIDENT_STATUSES, OPEN_INCIDENT_STATUSES } from '@1minitman/contracts';

// The security incidents register's rules (MOD-17-API-05, P-0656; MOD-17 plan §4.3 rules 12–15;
// TRX-437). No clock, database or framework.

export const INCIDENTS_PERMISSION = 'security.incidents';
export { OPEN_INCIDENT_STATUSES };

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** Rule 13: a status may only move forward (or stay). */
export const statusMayMove = (from: IncidentStatus, to: IncidentStatus): boolean =>
  INCIDENT_STATUSES.indexOf(to) >= INCIDENT_STATUSES.indexOf(from);

/** Rule 15: open is `open` or `contained`. */
export const isOpenIncident = (status: string): boolean =>
  (OPEN_INCIDENT_STATUSES as readonly string[]).includes(status);

/** Rule 12: the NDPA window for a `data_breach` incident (TR §13.4). */
export const BREACH_CLOCK_HOURS = 72;

/**
 * Rule 12's clock: only for a `data_breach`; 72 hours from `aware_at`; stopped by
 * `regulator_notified_at`. Overdue when the deadline has passed and no notice was recorded, or
 * the notice was recorded after it.
 */
export const breachClock = (
  incident: { category: string; aware_at: string; regulator_notified_at: string | null },
  now: Date,
): { deadline: string; notified_at: string | null; overdue: boolean } | null => {
  if (incident.category !== 'data_breach') return null;
  const deadline = new Date(Date.parse(incident.aware_at) + BREACH_CLOCK_HOURS * 3_600_000);
  const notified = incident.regulator_notified_at;
  const overdue = notified
    ? Date.parse(notified) > deadline.getTime()
    : now.getTime() > deadline.getTime();
  return { deadline: deadline.toISOString(), notified_at: notified, overdue };
};

/** Rule 14: the source table of each link kind, whose row keeps the incident's id. */
export const LINK_TABLES = {
  detection: 'security_detections',
  security_alert: 'admin_security_alerts',
  chain_run: 'admin_audit_chain_runs',
} as const;
