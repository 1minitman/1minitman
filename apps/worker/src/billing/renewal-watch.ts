import type { FlutterwaveClient } from '@1minitman/billing';
import type { Database } from '@1minitman/db';
import type { Logger } from '../platform/logger';
import { parseBufferHours } from './flutterwave-renewal';
import { unconfirmedGrace } from './renewal-unconfirmed';

// `billing.renewal_watch` (P-1292, TRX-1066; GAP-MOD10-124; migration 0351), hourly at :40. Flutterwave
// recommends polling as a backup to its webhooks, whose retries are optional. Each run looks at web
// (Flutterwave) plans whose period ended over two hours ago with no renewal recorded for it:
// - each charge Flutterwave lists for the customer since the day before the period end that our
//   ledger does not hold is written as a `renewal-poll:<id>` hand-off, which `billing.sync` applies
//   exactly as it applies the webhook (verified by id, matched, applied once). Nothing is applied
//   here;
// - with no such charge and the subscription cancelled at Flutterwave (it cancels one itself after
//   three failed charges), a `renewal-missed:` hand-off starts grace (rule 9). A cancel we asked
//   for is not one of these rows: it has `cancel_at_period_end`;
// - with no charge and the subscription still active at Flutterwave, the run waits while the
//   access buffer runs (ruling 7: the due date is undocumented, S6). Once the period end and the
//   buffer have passed with no charge, the plan goes into grace as for a declined renewal
//   (`renewal_silent`, ruling 9), so every due row settles and the list stays bounded; when that
//   grace ends, `billing.grace` stops the subscription at Flutterwave and alerts once;
// - when Flutterwave cannot be asked at all (no address, or every look-up fails) past the period
//   end and the buffer, the row still goes into grace, so it never stays due for ever (reviewer,
//   #1239), but as `renewal_unconfirmed`: nobody has seen that the renewal did not come (P-1313,
//   TRX-1087). Each run asks again for those rows, in grace or past its end. A charge found is handed
//   to `billing.sync` as above and recovers the row; Flutterwave answering with none is handed over
//   as a `renewal-missed:<row>:<period end>:confirmed` hand-off, which `billing.sync` records as a
//   `billing_issue` event (`renewal_confirmed`). Until then `billing.grace` holds the row at the end
//   of grace (no lapse, no stop at Flutterwave) and alerts once (`renewal_unconfirmed:<row>`).
// Flutterwave lists charges by e-mail only (no subscription or customer id filter), and a
// subscription is tied to the address its checkout was made out to (D1), which can differ from the
// member's current one (GAP-MOD10-48). So the address is read back from Flutterwave through the
// latest charge we hold on the row (verify by id), and charges are looked up under it and under the
// current address (coordinator, 30 Dec 2026). If that verify fails, the current address alone is
// used this hour and the row stays due: no skip, no alert. A charge found under either address is
// only handed to `billing.sync`, whose matching never applies another subscription's charge to this
// row. Flutterwave is only read here.

/** Rows considered per run. */
export const RENEWAL_WATCH_BATCH = 100;

export interface RenewalWatchDeps {
  database: Database;
  flutterwave: Pick<FlutterwaveClient, 'chargeIdsOf' | 'subscriptionIdsOf' | 'verifyById'> | null;
  logger: Logger;
  now?: () => Date;
}

export interface RenewalWatchOutcome {
  checked: number;
  /** `renewal-poll:` hand-offs written. */
  found: number;
  /** `renewal-missed:` hand-offs written: Flutterwave cancelled the subscription, no charge. */
  missed: number;
  /** The same, for no charge by the period end and the buffer while Flutterwave shows it active. */
  silent: number;
  /** The same, past the buffer when Flutterwave could not be asked (P-1313). */
  unconfirmed: number;
  /** `renewal_unconfirmed` grace rows Flutterwave has now answered for with no charge. */
  confirmed: number;
  /** Rows whose Flutterwave lookup failed; tried again next hour. */
  failed: number;
}

interface DueRow {
  id: string;
  member: string;
  email: string | null;
  period_end: string;
  provider_subscription_id: string | null;
}

const day = (at: Date) => at.toISOString().slice(0, 10);

type MissedReason =
  'renewal_missed' | 'renewal_silent' | 'renewal_unconfirmed' | 'renewal_confirmed';

/**
 * The addresses to look a row's charges up under: the one its Flutterwave subscription is tied to
 * (read back through the latest charge we hold on the row) and the member's current one, each once.
 * A failed or empty read leaves the current address alone.
 */
const addressesOf = async (deps: RenewalWatchDeps, row: DueRow): Promise<string[]> => {
  const addresses = new Set<string>();
  const [latest] = await deps.database.sql<{ id: string }[]>`
    SELECT provider_transaction_id AS id FROM transactions
     WHERE subscription_id = ${row.id}::uuid AND provider = 'flutterwave' AND status = 'succeeded'
     ORDER BY occurred_at DESC, id DESC LIMIT 1`;
  if (latest) {
    try {
      const charge = await deps.flutterwave!.verifyById(latest.id);
      if (charge?.customerEmail) addresses.add(charge.customerEmail.toLowerCase());
    } catch (error) {
      deps.logger.info('billing.renewal_watch used the current address only this hour', {
        subscription: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  if (row.email) addresses.add(row.email.toLowerCase());
  return [...addresses];
};

export const runRenewalWatch = async (
  deps: RenewalWatchDeps,
  {
    onlyUsers,
    batch = RENEWAL_WATCH_BATCH,
  }: {
    /** Tests only: consider these members' subscriptions and no others. */
    onlyUsers?: readonly string[];
    batch?: number;
  } = {},
): Promise<RenewalWatchOutcome | 'not_configured'> => {
  const { database, flutterwave } = deps;
  if (!flutterwave) return 'not_configured';
  const sql = database.sql;
  const now = (deps.now ?? (() => new Date()))();
  const scoped = onlyUsers ? sql`AND s.user_id = ANY(${[...onlyUsers]}::uuid[])` : sql``;
  const due = await sql<DueRow[]>`
    SELECT s.id::text AS id, s.user_id::text AS member, u.email::text AS email,
           s.current_period_end::text AS period_end, s.provider_subscription_id
      FROM subscriptions s JOIN users u ON u.id = s.user_id
     WHERE s.provider = 'flutterwave' AND s.status = 'active' AND NOT s.cancel_at_period_end
       AND s.current_period_end < ${now.toISOString()}::timestamptz - interval '2 hours'
       AND NOT EXISTS (SELECT 1 FROM transactions t
                        WHERE t.subscription_id = s.id AND t.kind = 'renewal'
                          AND t.occurred_at >= s.current_period_end - interval '1 day')
       ${scoped}
     ORDER BY s.current_period_end, s.id LIMIT ${batch}`;
  const outcome: RenewalWatchOutcome = {
    checked: 0,
    found: 0,
    missed: 0,
    silent: 0,
    unconfirmed: 0,
    confirmed: 0,
    failed: 0,
  };
  const [buffer] = await sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = 'billing.web_renewal_buffer_hours'`;
  const bufferMs = parseBufferHours(buffer?.value) * 3_600_000;
  /**
   * The hand-off that starts grace (ruling 9), once per row and period end; for a
   * `renewal_unconfirmed` row, the one that confirms it, once more under `:confirmed`.
   */
  const missedHandOff = async (row: DueRow, reason: MissedReason) => {
    const suffix = reason === 'renewal_confirmed' ? ':confirmed' : '';
    const [written] = await sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`renewal-missed:${row.id}:${row.period_end}${suffix}`},
              'subscription.renewal_missed', true,
              ${JSON.stringify({ source: 'renewal_missed', data: { member_id: row.member, subscription_id: row.id, period_end: row.period_end, reason } })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING
      RETURNING id::text AS id`;
    if (!written) return;
    if (reason === 'renewal_missed') outcome.missed += 1;
    else if (reason === 'renewal_silent') outcome.silent += 1;
    else if (reason === 'renewal_unconfirmed') outcome.unconfirmed += 1;
    else outcome.confirmed += 1;
  };
  /**
   * The charges Flutterwave lists for the row since the day before its period end that our ledger
   * does not hold, each handed to `billing.sync` once; null when there is no address to ask under.
   * Throws when Flutterwave cannot be read.
   */
  const freshCharges = async (
    row: DueRow,
  ): Promise<{ emails: string[]; fresh: string[] } | null> => {
    const emails = await addressesOf(deps, row);
    if (emails.length === 0) return null;
    const from = day(new Date(new Date(row.period_end).getTime() - 24 * 3600 * 1000));
    const ids = [
      ...new Set(
        (
          await Promise.all(emails.map((email) => flutterwave.chargeIdsOf(email, from, day(now))))
        ).flat(),
      ),
    ];
    const known =
      ids.length === 0
        ? []
        : await sql<{ id: string }[]>`
            SELECT provider_transaction_id AS id FROM transactions
             WHERE provider = 'flutterwave' AND provider_transaction_id IN ${sql(ids)}`;
    const fresh = ids.filter((id) => !known.some((k) => k.id === id));
    for (const id of fresh) {
      const [written] = await sql<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES ('flutterwave', ${`renewal-poll:${id}`}, 'charge.completed', true,
                ${JSON.stringify({ source: 'renewal_poll', data: { id } })}::jsonb)
        ON CONFLICT (provider, event_id) DO NOTHING
        RETURNING id::text AS id`;
      if (written) outcome.found += 1;
    }
    return { emails, fresh };
  };
  for (const row of due) {
    outcome.checked += 1;
    // Ruling 9: past the period end and the access buffer with no charge recorded, the row goes into
    // grace even when Flutterwave cannot be asked; as `renewal_unconfirmed`, which `billing.grace`
    // will not end until Flutterwave has answered (P-1313). Inside the buffer it stays due.
    const pastBuffer = new Date(row.period_end).getTime() + bufferMs <= now.getTime();
    try {
      const looked = await freshCharges(row);
      if (!looked) {
        if (pastBuffer) await missedHandOff(row, 'renewal_unconfirmed');
        continue;
      }
      const { emails, fresh } = looked;
      const subscription = row.provider_subscription_id;
      if (fresh.length === 0) {
        const cancelled =
          subscription && /^[0-9]+$/.test(subscription)
            ? (
                await Promise.all(
                  emails.map((email) => flutterwave.subscriptionIdsOf(email, 'cancelled')),
                )
              )
                .flat()
                .includes(subscription)
            : false;
        // Ruling 9: no charge by the period end and the access buffer is treated as a declined
        // renewal, whatever Flutterwave shows: grace from the period end. When grace ends,
        // `billing.grace` stops the subscription at Flutterwave and alerts once.
        if (cancelled) await missedHandOff(row, 'renewal_missed');
        else if (pastBuffer) await missedHandOff(row, 'renewal_silent');
      }
    } catch (error) {
      outcome.failed += 1;
      deps.logger.warn('billing.renewal_watch could not read Flutterwave for a subscription', {
        subscription: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      if (pastBuffer) await missedHandOff(row, 'renewal_unconfirmed');
    }
  }

  // P-1313: the `renewal_unconfirmed` grace rows not yet confirmed, in grace or held past its end.
  // They are asked in turn, longest unasked first (never asked first): each ask stamps `asked_at` on
  // the row's own grace hand-off, so rows Flutterwave never answers for cannot keep later rows out
  // of the batch (reviewer, #1258).
  const unsure = await sql<DueRow[]>`
    SELECT s.id::text AS id, s.user_id::text AS member, u.email::text AS email,
           s.current_period_end::text AS period_end, s.provider_subscription_id
      FROM subscriptions s JOIN users u ON u.id = s.user_id
      LEFT JOIN webhook_events w
        ON w.provider = 'flutterwave'
       AND w.event_id = 'renewal-missed:' || s.id::text || ':' || s.current_period_end::text
     WHERE s.provider = 'flutterwave' AND s.status = 'grace' AND ${unconfirmedGrace(sql)}
       ${scoped}
     ORDER BY (w.payload ->> 'asked_at')::timestamptz NULLS FIRST, s.grace_ends_at, s.id
     LIMIT ${batch}`;
  for (const row of unsure) {
    outcome.checked += 1;
    await sql`
      UPDATE webhook_events
         SET payload = jsonb_set(payload, '{asked_at}', to_jsonb(${now.toISOString()}::text))
       WHERE provider = 'flutterwave' AND event_id = ${`renewal-missed:${row.id}:${row.period_end}`}`;
    try {
      const looked = await freshCharges(row);
      // No address: still unconfirmed; asked again next hour.
      if (looked && looked.fresh.length === 0) await missedHandOff(row, 'renewal_confirmed');
    } catch (error) {
      outcome.failed += 1;
      deps.logger.warn('billing.renewal_watch could not read Flutterwave for a subscription', {
        subscription: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return outcome;
};
