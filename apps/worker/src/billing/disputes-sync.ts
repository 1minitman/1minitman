import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { Chargeback, FlutterwaveChargebacks } from '@1minitman/billing';
import { readWholeSetting } from '../config/settings';
import type { Logger } from '../platform/logger';
import { openChargebackCases } from './chargeback-case';

/**
 * `billing.disputes_sync` (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308; GAP-MOD10-63):
 * every hour (`worker_jobs.cron` '35 * * * *', migration 0125) Flutterwave's chargebacks opened in
 * the last {@link WINDOW_DAYS} days are listed and copied into `disputes`, one row per chargeback
 * (`provider_dispute_id`). Flutterwave documents no chargeback webhook, so the list is the only
 * source. A chargeback on a payment we have no row for is counted and logged without its
 * details, never inserted (`disputes.transaction_id` is required); the admins who handle disputes
 * are alerted to it once (GAP-MOD10-63).
 *
 * Every run also alerts those admins, once per dispute, to one still open within
 * {@link DUE_ALERT_HOURS} hours of its due date, whether undecided or decided but not yet applied
 * at Flutterwave: a missed deadline loses the dispute by default (coordinator, 14 Dec 2026).
 *
 * A dispute's status only moves forward (open → under review → closed, won or lost): an hourly
 * list that has not caught up with a decision we sent never reopens it, and a closed dispute is
 * never changed. A lost dispute only suggests a restriction (rule 23): it opens a chargeback
 * review case for a moderator (P-0870, `chargeback-case.ts`); nothing here restricts anyone.
 */

/** How far back each run lists: card schemes allow chargebacks up to 120 days, plus the review. */
export const WINDOW_DAYS = 180;
/** At most this many pages a run; the rest wait for the next hour. */
const MAX_PAGES = 50;
/** An open dispute this close to its due date raises an alert. */
export const DUE_ALERT_HOURS = 24;
/** P-1008 (TRX-784): both as keys, read when each run starts (migration 0290). */
export const DISPUTES_SETTINGS = {
  lookbackDays: { key: 'billing.disputes_lookback_days', fallback: WINDOW_DAYS, min: 30, max: 365 },
  dueAlertHours: {
    key: 'billing.dispute_due_alert_hours',
    fallback: DUE_ALERT_HOURS,
    min: 1,
    max: 168,
  },
} as const;
/** Who is alerted: the admins who may decide disputes (ADM A20). */
export const DISPUTES_PERMISSION = 'billing.disputes';
export const DISPUTE_DUE_TYPE = 'billing.dispute_due';
export const CHARGEBACK_UNMATCHED_TYPE = 'billing.chargeback_unmatched';

type DisputeStatus = 'needs_response' | 'under_review' | 'won' | 'lost' | 'closed';

/** Flutterwave's chargeback status → ours; null for one we do not know (left as it is). */
export const disputeStatusOf = (status: string): DisputeStatus | null =>
  (
    ({
      initiated: 'needs_response',
      pending: 'needs_response',
      declined: 'under_review',
      accepted: 'closed',
      won: 'won',
      lost: 'lost',
    }) as Record<string, DisputeStatus>
  )[status] ?? null;

export interface DisputesOutcome {
  pages: number;
  seen: number;
  saved: number;
  unmatched: number;
  unknownStatus: number;
  /** Admin notifications written this run (one per admin and alert). */
  alerted: number;
  /** Chargeback review cases opened this run, one per lost dispute (rule 23, P-0870). */
  casesOpened: number;
}

/**
 * One high-priority notification per admin holding `billing.disputes`, as `job.failed` is written
 * (failure-notifier): the title is an identifier, not copy; the dedupe key makes it once.
 */
const alert = async (
  database: Database,
  type: string,
  title: string,
  link: string,
  dedupeKey: string,
) => {
  const rows = await database.sql<{ admin_id: string }[]>`
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT DISTINCT u.id, ${type}, 1, ${title.slice(0, 120)}, ${link}, ${dedupeKey}
      FROM admin_users u
      JOIN admin_user_roles ur ON ur.admin_id = u.id
                              AND ur.revoked_at IS NULL
                              AND (ur.expires_at IS NULL OR ur.expires_at > now())
      JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
      JOIN admin_role_permissions rp ON rp.role_id = r.id
                                    AND rp.permission_key = ${DISPUTES_PERMISSION}
     WHERE u.status = 'active'
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING admin_id`;
  return rows.length;
};

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** The due date Flutterwave gives, or null when it is missing or unreadable. */
const dueOf = (raw: string | null) => {
  if (!raw) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

const save = async (database: Database, chargeback: Chargeback, status: DisputeStatus) => {
  const final = status === 'won' || status === 'lost' || status === 'closed';
  const rows = await database.sql<{ id: string }[]>`
    WITH paid AS (
      SELECT id, amount_usd_cents FROM transactions
       WHERE provider = 'flutterwave' AND provider_transaction_id = ${chargeback.transactionId}
         AND kind <> 'refund'
       ORDER BY created_at LIMIT 1
    )
    INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents, status,
                          evidence_due_by, closed_at)
    SELECT paid.id, ${chargeback.id},
           ${(chargeback.comment ?? chargeback.stage ?? 'not given').slice(0, 500)},
           -- Never more than was paid: the amount is in the charge's currency (GAP-MOD10-63).
           LEAST(COALESCE(${chargeback.amountUsdCents}::int, paid.amount_usd_cents),
                 paid.amount_usd_cents),
           ${status}::dispute_status_t, ${dueOf(chargeback.dueDate)}::timestamptz,
           ${final ? database.sql`now()` : database.sql`NULL`}
      FROM paid
    ON CONFLICT (provider_dispute_id) DO UPDATE
       SET status = EXCLUDED.status,
           evidence_due_by = COALESCE(EXCLUDED.evidence_due_by, disputes.evidence_due_by),
           closed_at = COALESCE(disputes.closed_at, EXCLUDED.closed_at)
     WHERE disputes.status NOT IN ('won', 'lost', 'closed')
       AND (disputes.status = EXCLUDED.status
            OR disputes.status = 'needs_response'
            OR EXCLUDED.status IN ('won', 'lost', 'closed'))
    RETURNING id::text AS id`;
  if (rows.length > 0) return 'saved' as const;
  const [known] = await database.sql<{ one: number }[]>`
    SELECT 1 AS one FROM disputes WHERE provider_dispute_id = ${chargeback.id}`;
  return known ? ('kept' as const) : ('unmatched' as const);
};

export const syncDisputes = async (
  deps: {
    database: Database;
    /** Null while `FLUTTERWAVE_SECRET_KEY` is unset: nothing is listed, the alerts still run. */
    chargebacks: FlutterwaveChargebacks | null;
    logger: Logger;
    now?: () => Date;
  },
  options: { signal?: AbortSignal } = {},
): Promise<DisputesOutcome> => {
  const now = deps.now?.() ?? new Date();
  const lookbackDays = await readWholeSetting(deps.database, DISPUTES_SETTINGS.lookbackDays);
  const dueAlertHours = await readWholeSetting(deps.database, DISPUTES_SETTINGS.dueAlertHours);
  const from = dayOf(new Date(now.getTime() - lookbackDays * 86_400_000));
  const outcome: DisputesOutcome = {
    pages: 0,
    seen: 0,
    saved: 0,
    unmatched: 0,
    unknownStatus: 0,
    alerted: 0,
    casesOpened: 0,
  };
  const unmatched: string[] = [];
  let total = 1;
  for (let page = 1; deps.chargebacks && page <= Math.min(total, MAX_PAGES); page += 1) {
    if (options.signal?.aborted) break;
    const listed = await deps.chargebacks.list(page, from);
    total = listed.totalPages;
    outcome.pages += 1;
    for (const chargeback of listed.items) {
      outcome.seen += 1;
      const status = disputeStatusOf(chargeback.status);
      if (!status) {
        outcome.unknownStatus += 1;
        continue;
      }
      const result = chargeback.transactionId
        ? await save(deps.database, chargeback, status)
        : ('unmatched' as const);
      if (result === 'saved') outcome.saved += 1;
      // Only an open one needs a person; a closed one is history.
      if (result === 'unmatched') {
        outcome.unmatched += 1;
        if (status === 'needs_response') unmatched.push(chargeback.id);
      }
    }
  }
  // Rule 23 (P-0870): every lost dispute's chargeback review case, those saved lost this run and
  // any still missing one; opening one again changes nothing.
  outcome.casesOpened = (await openChargebackCases(deps.database.sql)).length;
  for (const id of unmatched) {
    outcome.alerted += await alert(
      deps.database,
      CHARGEBACK_UNMATCHED_TYPE,
      id,
      ADMIN_NOTICE_LINKS.disputes(),
      `${CHARGEBACK_UNMATCHED_TYPE}:${id}`,
    );
  }
  const due = await deps.database.sql<{ id: string }[]>`
    SELECT id::text AS id FROM disputes
     WHERE status = 'needs_response' AND evidence_submitted_at IS NULL
       AND evidence_due_by IS NOT NULL
       AND evidence_due_by <= ${now.toISOString()}::timestamptz
                              + make_interval(hours => ${dueAlertHours})
     ORDER BY evidence_due_by`;
  for (const { id } of due) {
    outcome.alerted += await alert(
      deps.database,
      DISPUTE_DUE_TYPE,
      id,
      ADMIN_NOTICE_LINKS.dispute(id),
      `${DISPUTE_DUE_TYPE}:${id}`,
    );
  }
  // Counts only: a chargeback's ids and amounts stay out of the log.
  if (outcome.unmatched > 0) {
    deps.logger.warn('billing.disputes_sync: chargebacks on payments we have no row for', {
      unmatched: outcome.unmatched,
    });
  }
  return outcome;
};
