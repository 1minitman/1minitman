import {
  type Database,
  funnel,
  funnelWindowsDays,
  markets,
  matchingHealth,
  safetyKpis,
  retention,
  type Tx,
} from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { AdminAnalytics } from '../application/ports';

// MOD-18-API-04b (P-0607): the A34 reads on the admin pool (`app_admin_api`), each in one
// read-only transaction (one snapshot for a read of several statements; not `withAdminTx`: no
// bypass, no write). The shapes are P-0606's cells, renamed to the contract's snake case.

/** Runs one read in a transaction it owns. */
export type AnalyticsReader = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** One read-only transaction on `database` per read: a write inside fails (25006). */
export const readOnlyReader =
  (database: Database): AnalyticsReader =>
  (fn) =>
    database.db.transaction(fn, { accessMode: 'read only' });

export const postgresAdminAnalytics = (database: Database): AdminAnalytics =>
  adminAnalyticsOver(readOnlyReader(database));

/** The A34 reads over any reader (the route tests pass one bound to their fixture's transaction). */
export const adminAnalyticsOver = (reader: AnalyticsReader): AdminAnalytics => ({
  funnel: (scopes, q) =>
    reader(async (tx) => {
      // `analytics.funnel_windows_days` narrows the contract's 7, 30 and 90 (P-1001, TRX-777).
      if (!(await funnelWindowsDays(tx)).includes(q.within_days)) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'within_days',
              code: 'not_allowed',
              message: 'This funnel window is turned off (analytics.funnel_windows_days).',
            },
          ],
        });
      }
      return funnel(tx, {
        range: { from: q.from, to: q.to },
        withinDays: q.within_days,
        scopes,
        filter: {
          ...(q.country ? { country: q.country } : {}),
          ...(q.platform ? { platform: q.platform } : {}),
          ...(q.signup_path ? { signupPath: q.signup_path } : {}),
          ...(q.locale ? { locale: q.locale } : {}),
        },
        ...(q.breakdown ? { breakdown: q.breakdown } : {}),
      });
    }),

  retention: async (scopes, q) => ({
    rows: await reader((tx) =>
      retention(tx, {
        range: { from: q.from, to: q.to },
        cohort: q.cohort,
        basis: q.metric,
        periods: q.periods,
        scopes,
        ...(q.country ? { country: q.country } : {}),
      }),
    ),
  }),

  matching: async (scopes, q) => {
    const m = await reader((tx) =>
      matchingHealth(tx, {
        range: { from: q.from, to: q.to },
        scopes,
        ...(q.country ? { country: q.country } : {}),
      }),
    );
    return {
      match_rate: m.matchRate,
      maybe_share: m.maybeShare,
      intro_start_rate: m.introStartRate,
      intro_completion: m.introCompletion,
      keep_talking_rate: m.keepTalkingRate,
      expired_intro_rate: m.expiredIntroRate,
    };
  },

  safety: async (scopes, q) => {
    const s = await reader((tx) =>
      safetyKpis(tx, {
        range: { from: q.from, to: q.to },
        scopes,
        ...(q.country ? { country: q.country } : {}),
      }),
    );
    return {
      active_members: s.activeMembers,
      reports_per_1000_active: s.reportsPer1000Active,
      fake_or_scam_reports_per_1000_active: s.fakeOrScamReportsPer1000Active,
      report_sla_compliance: s.reportSlaCompliance,
      under_one_hour_compliance: s.underOneHourCompliance,
      escalation_acknowledge: {
        median_seconds: s.escalationAcknowledge.medianSeconds,
        acknowledged: s.escalationAcknowledge.acknowledged,
        open: s.escalationAcknowledge.open,
        suppressed: s.escalationAcknowledge.suppressed,
      },
      blocks_per_1000_active: s.blocksPer1000Active,
      restriction_rate: s.restrictionRate,
      appeal_overturn_rate: s.appealOverturnRate,
    };
  },

  markets: async (scopes, q) => {
    const m = await reader((tx) => markets(tx, { range: { from: q.from, to: q.to }, scopes }));
    return {
      rows: m.rows.map((r) => ({
        country: r.country,
        signups: r.signups,
        verified: r.verified,
        matches: r.matches,
        active: r.active,
        reports_per_1000_active: r.reportsPer1000Active,
        paid: r.paid,
      })),
      total: {
        signups: m.total.signups,
        verified: m.total.verified,
        matches: m.total.matches,
        active: m.total.active,
        reports_per_1000_active: m.total.reportsPer1000Active,
        paid: m.total.paid,
      },
    };
  },
});
