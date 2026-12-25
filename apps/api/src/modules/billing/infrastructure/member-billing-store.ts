import type {
  BillingHistoryItem,
  BillingHistoryPage,
  CursorQuery,
  MemberBilling,
} from '@1minitman/contracts';
import { recordWebhookEvent, withMemberTx, type Database, type Tx } from '@1minitman/db';
import { invoices, products, transactions } from '@1minitman/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import { bannerOf, billedViaOf, type LiveSubscription } from '../domain/banner';

// BL1 and BL2 reads (MOD-10-API-05a, P-0510; plan §4.1; TRX-298). Every query runs as the member:
// the six billing tables have row-level security (migration 0118) and the member API reads none
// of their vendor references (roles.sql), and each statement names the member as well. Nothing
// here selects a column the member API may not read.

export interface MemberBillingStore {
  /** BL1; `restricted` while a restriction is live (plan §4.1). */
  billing(memberId: string): Promise<MemberBilling | 'restricted'>;
  /** BL2, newest first; only the given environments (GAP-MOD10-35). */
  history(memberId: string, query: CursorQuery): Promise<BillingHistoryPage>;
  /** The storage key of the member's own rendered invoice; `null` while unrendered. */
  invoiceKey(memberId: string, invoiceId: string): Promise<{ key: string | null } | 'not_found'>;
  /**
   * BL1 "Restore purchases" (MOD-10-API-05b, P-0511; TRX-299): records the member's restore for
   * `billing.sync`, at most once per member per clock hour (`recorded` false when this hour's was
   * already recorded: it is not run again), and answers BL1 as it stands; `restricted` records
   * nothing.
   */
  requestRestore(
    memberId: string,
  ): Promise<{ billing: MemberBilling; recorded: boolean } | 'restricted'>;
}

/**
 * The stored event id of a member's restore in this clock hour (`webhook_events` is unique on it).
 * The hour is a dedupe window, not a limit: the `billing.restore` policy caps taps (P-1000).
 */
export const restoreEventId = (memberId: string, at: Date) =>
  `restore:${memberId}:${Math.floor(at.getTime() / 3_600_000)}`;

/** The statuses of a restore event still waiting for its re-read. */
const PENDING_STATUSES = ['received', 'processing'] as const;

/** The statuses that make a subscription live; `uq_subs_one_live` allows one such row per member. */
const LIVE = ['trialing', 'active', 'grace', 'on_hold', 'cancelled', 'paused'] as const;

/** Newest first; the uuid v7 id breaks ties. */
export const historyList = defineKeysetList({
  list: 'member.billing.history',
  sorts: {
    occurred_at: { column: transactions.occurredAt, kind: 'timestamp', direction: 'desc' },
  },
  id: transactions.id,
});

const iso = (value: Date | string) => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

export const createMemberBillingStore = (
  database: Database,
  options: { environments: readonly ('production' | 'sandbox')[]; now?: () => Date },
): MemberBillingStore => {
  // Sandbox rows (store sandbox, provider test mode) reach a member's reads only outside
  // production (GAP-MOD10-35): the summary's subscription and trial, the history and the receipt.
  const environments = sql.join(
    options.environments.map((e) => sql`${e}`),
    sql`, `,
  );
  const store: MemberBillingStore = {
    billing: (memberId) =>
      withMemberTx(database, memberId, async (tx) => {
        const [me] = await rows<{ plan: 'free' | 'premium' | 'gold'; is_restricted: boolean }>(
          tx,
          sql`SELECT plan::text AS plan, is_restricted FROM v_member_entitlements
             WHERE user_id = ${memberId}::uuid`,
        );
        if (!me) throw new Error('member without an entitlement row');
        if (me.is_restricted) return 'restricted';
        const [sub] = await rows<{
          plan: 'premium' | 'gold';
          status: LiveSubscription['status'];
          provider: string;
          current_period_end: Date;
          cancel_at_period_end: boolean;
          grace_ends_at: Date | null;
          trial_end: Date | null;
          scheduled_plan: 'free' | 'premium' | 'gold' | null;
          scheduled_change_at: Date | null;
        }>(
          tx,
          sql`SELECT plan_code::text AS plan, status::text AS status, provider::text AS provider,
                   current_period_end, cancel_at_period_end, grace_ends_at, trial_end,
                   scheduled_plan_code::text AS scheduled_plan, scheduled_change_at
              FROM subscriptions
             WHERE user_id = ${memberId}::uuid
               AND status::text IN (${sql.join(
                 LIVE.map((s) => sql`${s}`),
                 sql`, `,
               )})
               AND environment IN (${environments})
             LIMIT 1`,
        );
        const billedVia = sub ? billedViaOf(sub.provider) : null;
        const [card] =
          billedVia === 'flutterwave'
            ? await rows<{
                card_brand: string | null;
                card_last4: string | null;
                exp_month: number | null;
                exp_year: number | null;
              }>(
                tx,
                sql`SELECT card_brand, card_last4, exp_month, exp_year FROM payment_methods
                   WHERE user_id = ${memberId}::uuid AND removed_at IS NULL
                   ORDER BY is_default DESC, created_at DESC LIMIT 1`,
              )
            : [];
        const [trial] = await rows<{
          started_at: Date;
          ends_at: Date;
          converted_at: Date | null;
          cancelled_at: Date | null;
        }>(
          tx,
          sql`SELECT t.started_at, t.ends_at, t.converted_at, t.cancelled_at FROM trials t
             WHERE t.user_id = ${memberId}::uuid
               AND (t.subscription_id IS NULL OR EXISTS (
                     SELECT 1 FROM subscriptions s
                      WHERE s.id = t.subscription_id AND s.environment IN (${environments})))
             ORDER BY t.started_at DESC LIMIT 1`,
        );
        const [link] =
          billedVia === 'app_store' || billedVia === 'google_play'
            ? await rows<{ url: string | null }>(
                tx,
                sql`SELECT value #>> '{}' AS url FROM remote_config
                   WHERE key = ${`billing.store_manage_url.${billedVia}`}`,
              )
            : [];
        return {
          plan: me.plan,
          banner: bannerOf(
            sub
              ? {
                  status: sub.status,
                  cancelAtPeriodEnd: sub.cancel_at_period_end,
                  scheduledPlan: sub.scheduled_plan,
                  plan: sub.plan,
                }
              : null,
          ),
          subscription:
            sub && billedVia
              ? {
                  plan: sub.plan,
                  status: sub.status,
                  billed_via: billedVia,
                  current_period_end: iso(sub.current_period_end),
                  cancel_at_period_end: sub.cancel_at_period_end,
                  grace_ends_at: isoOrNull(sub.grace_ends_at),
                  trial_end: isoOrNull(sub.trial_end),
                  scheduled_plan: sub.scheduled_plan,
                  scheduled_change_at: isoOrNull(sub.scheduled_change_at),
                }
              : null,
          payment_method: card
            ? {
                brand: card.card_brand,
                last4: card.card_last4,
                exp_month: card.exp_month,
                exp_year: card.exp_year,
              }
            : null,
          trial: trial
            ? {
                started_at: iso(trial.started_at),
                ends_at: iso(trial.ends_at),
                converted_at: isoOrNull(trial.converted_at),
                cancelled_at: isoOrNull(trial.cancelled_at),
              }
            : null,
          store_manage_url: link?.url ?? null,
        };
      }),

    history: (memberId, query) =>
      withMemberTx(database, memberId, async (tx) => {
        const page = historyList.plan({ ...query, sort: 'occurred_at' });
        const found = await tx
          .select({
            id: transactions.id,
            occurredAt: transactions.occurredAt,
            kind: transactions.kind,
            status: transactions.status,
            product: products.code,
            provider: transactions.provider,
            amount: transactions.amountUsdCents,
            credit: transactions.prorationCreditUsdCents,
            tax: transactions.taxUsdCents,
            chargedMinor: transactions.chargedAmountMinor,
            chargedCurrency: transactions.chargedCurrency,
            cardBrand: transactions.cardBrand,
            cardLast4: transactions.cardLast4,
            invoiceId: invoices.id,
            invoiceNumber: invoices.number,
            cursor_key: page.key,
          })
          .from(transactions)
          .innerJoin(products, eq(products.id, transactions.productId))
          .leftJoin(invoices, eq(invoices.transactionId, transactions.id))
          .where(
            and(
              eq(transactions.userId, memberId),
              inArray(transactions.environment, [...options.environments]),
              page.where,
            ),
          )
          .orderBy(...page.orderBy)
          .limit(page.fetch);
        return page.toResponse(found, (row): BillingHistoryItem => ({
          id: row.id,
          occurred_at: iso(row.occurredAt),
          kind: row.kind as BillingHistoryItem['kind'],
          status: row.status as BillingHistoryItem['status'],
          product: row.product,
          billed_via: billedViaOf(row.provider),
          amount_usd_cents: Number(row.amount),
          proration_credit_usd_cents: Number(row.credit),
          tax_usd_cents: Number(row.tax),
          charged_amount_minor: row.chargedMinor === null ? null : Number(row.chargedMinor),
          charged_currency: row.chargedCurrency,
          card_brand: row.cardBrand,
          card_last4: row.cardLast4,
          invoice_id: row.invoiceId,
          invoice_number: row.invoiceNumber,
        }));
      }),

    invoiceKey: (memberId, invoiceId) =>
      withMemberTx(database, memberId, async (tx) => {
        const [own] = await rows<{ id: string }>(
          tx,
          sql`SELECT i.id::text AS id FROM invoices i
              JOIN transactions t ON t.id = i.transaction_id
             WHERE i.id = ${invoiceId}::uuid AND i.user_id = ${memberId}::uuid
               AND t.environment IN (${environments})`,
        );
        if (!own) return 'not_found';
        const [row] = await rows<{ key: string | null }>(
          tx,
          sql`SELECT invoice_pdf_key(${invoiceId}::uuid) AS key`,
        );
        return { key: row?.key ?? null };
      }),

    requestRestore: async (memberId) => {
      const billing = await store.billing(memberId);
      if (billing === 'restricted') return 'restricted';
      // The server names the member; the row's only power is a re-read of that member's record
      // (P-0511). The webhook intake stores an outside RESTORE as ignored, so only these rows act.
      // P-1000: dedupe only while this hour's restore is still waiting, since its re-read covers
      // a second tap. Once it has run, a new tap records a fresh event with a suffixed id, so the
      // ledger stays append-only and the member's store state is read again.
      const base = restoreEventId(memberId, (options.now ?? (() => new Date()))());
      const earlier = (await database.db.execute(sql`
        SELECT status FROM webhook_events
         WHERE provider = 'revenuecat'
           AND (event_id = ${base} OR event_id LIKE ${`${base}:%`})`)) as unknown as {
        status: string;
      }[];
      if (earlier.some((row) => (PENDING_STATUSES as readonly string[]).includes(row.status))) {
        return { billing, recorded: false };
      }
      const eventId = earlier.length === 0 ? base : `${base}:${earlier.length + 1}`;
      const stored = await recordWebhookEvent(database, {
        provider: 'revenuecat',
        eventId,
        eventType: 'RESTORE',
        signatureValid: true,
        payload: { event: { id: eventId, type: 'RESTORE', app_user_id: memberId } },
        status: 'received',
      });
      return { billing, recorded: stored !== null };
    },
  };
  return store;
};
