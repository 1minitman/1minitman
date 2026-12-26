import type { Database } from '@1minitman/db';
import type { FlutterwaveClient, ProviderSubscriber, RevenueCatClient } from '@1minitman/billing';
import type { FailureNotifier } from '../platform/failure-notifier';
import type { Logger } from '../platform/logger';
import { raiseStuckItems } from '../platform/stuck-items';

// `billing.reconcile` (MOD-10-WRK-02, P-0526; plan §4.2, §8 row 13; [DDR B72]; TRX-313). Daily
// (`15 2 * * *`, migration 0113): our ledger against each provider for the previous UTC day.
// One `reconciliation_runs` row per provider and day (a second run of the same day adds none);
// each difference is upserted into `reconciliation_items` on (provider, kind, provider
// transaction id), and an open item whose transaction now agrees is marked `resolved`.
// - Flutterwave: each charge is re-read by our reference (`verify_by_reference`):
//   `missing_provider` when Flutterwave has none, `status_mismatch` when its status is not
//   `successful` for a charge we hold as taken (or the other way round), `amount_mismatch` when
//   the amounts differ.
// - App Store and Google Play (through RevenueCat): each member with a store charge that day is
//   re-read. A one-off purchase (Black Badge) is matched on its store transaction id, both ways
//   (`missing_provider`, `missing_ours`); a subscription charge is `missing_provider` when
//   RevenueCat knows no such member or no subscription to that product.
// RevenueCat's v1 record has no per-renewal transaction and Flutterwave's transaction list is not
// read yet, so per-renewal store checks and Flutterwave's `missing_ours` wait (GAP-MOD10-89).
// A provider without its key is not reconciled (no run row; the job logs it); a provider that
// fails mid-run leaves a `failed` run with the error's name and no item changed.
// Production reconciles production rows only; other environments reconcile both.

export const RECONCILE_PROVIDERS = ['flutterwave', 'app_store', 'google_play'] as const;
export type ReconcileProvider = (typeof RECONCILE_PROVIDERS)[number];
export type ItemKind = 'missing_ours' | 'missing_provider' | 'amount_mismatch' | 'status_mismatch';

const CHARGE_KINDS = '{purchase,renewal,upgrade,trial_conversion}';
const TAKEN = new Set(['succeeded', 'refunded', 'partially_refunded', 'disputed']);
const DAY_MS = 86_400_000;

export interface Difference {
  kind: ItemKind;
  providerTransactionId: string;
  transactionId: string | null;
  ours: Record<string, unknown> | null;
  theirs: Record<string, unknown> | null;
}

export interface OurCharge {
  id: string;
  user_id: string;
  provider_transaction_id: string;
  idempotency_key: string;
  status: string;
  amount: number;
  one_off: boolean;
  store_product_id: string | null;
  occurred_at: string;
}

export interface ReconcileDeps {
  database: Database;
  /** Null without `FLUTTERWAVE_SECRET_KEY`. */
  flutterwave: Pick<FlutterwaveClient, 'verifyByReference'> | null;
  /** Null without `REVENUECAT_SECRET_API_KEY`. */
  revenueCat: Pick<RevenueCatClient, 'subscriber'> | null;
  /** Production reads production rows only. */
  productionOnly: boolean;
  /**
   * P-1086 (TRX-862): `job.failed` for each provider-day run that ends `failed` (never retried
   * automatically). The job passes the console's notifier; absent, none is written.
   */
  notifier?: FailureNotifier;
  logger?: Logger;
}

export type ProviderResult =
  | { provider: ReconcileProvider; state: 'not_configured' | 'already_run' }
  | {
      provider: ReconcileProvider;
      state: 'completed';
      runId: string;
      items: number;
      resolved: number;
    }
  | { provider: ReconcileProvider; state: 'failed'; runId: string; error: string };

/** The previous whole UTC day before `now`. */
export const rangeOf = (now: Date): { from: Date; to: Date } => {
  const to = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
  return { from: new Date(to.getTime() - DAY_MS), to };
};

/** Flutterwave's differences for its charges (pure but for the client). */
export const flutterwaveDifferences = async (
  client: Pick<FlutterwaveClient, 'verifyByReference'>,
  charges: readonly OurCharge[],
): Promise<Difference[]> => {
  const out: Difference[] = [];
  for (const charge of charges) {
    const txRef = charge.idempotency_key.replace(/^flutterwave:/, '');
    const ours = { status: charge.status, amount_usd_cents: charge.amount, tx_ref: txRef };
    const base = {
      providerTransactionId: charge.provider_transaction_id,
      transactionId: charge.id,
      ours,
    };
    const theirs = await client.verifyByReference(txRef);
    if (!theirs) {
      out.push({ ...base, kind: 'missing_provider', theirs: null });
      continue;
    }
    const seen = { status: theirs.status, amount_usd_cents: theirs.amountUsdCents, id: theirs.id };
    if ((theirs.status === 'successful') !== TAKEN.has(charge.status)) {
      out.push({ ...base, kind: 'status_mismatch', theirs: seen });
    } else if (theirs.amountUsdCents !== charge.amount) {
      out.push({ ...base, kind: 'amount_mismatch', theirs: seen });
    }
  }
  return out;
};

/** A store's differences for one member's charges that day, from their RevenueCat record. */
export const storeDifferences = (
  store: 'app_store' | 'google_play',
  charges: readonly OurCharge[],
  subscriber: ProviderSubscriber | null,
  range: { from: Date; to: Date },
  productionOnly: boolean,
): Difference[] => {
  const out: Difference[] = [];
  const purchases = Object.entries(subscriber?.purchases ?? {}).flatMap(([productId, list]) =>
    list.map((p) => ({ ...p, productId })),
  );
  const known = new Set(purchases.map((p) => p.storeTransactionId));
  for (const charge of charges) {
    const ours = { status: charge.status, amount_usd_cents: charge.amount };
    const base = {
      providerTransactionId: charge.provider_transaction_id,
      transactionId: charge.id,
      ours,
    };
    const found = charge.one_off
      ? known.has(charge.provider_transaction_id)
      : charge.store_product_id !== null &&
        subscriber?.subscriptions[charge.store_product_id] !== undefined;
    if (!found) out.push({ ...base, kind: 'missing_provider', theirs: null });
  }
  const ledger = new Set(charges.map((c) => c.provider_transaction_id));
  for (const p of purchases) {
    const at = new Date(p.purchasedAt).getTime();
    if (p.store !== store || at < range.from.getTime() || at >= range.to.getTime()) continue;
    if (productionOnly && p.sandbox) continue;
    if (ledger.has(p.storeTransactionId)) continue;
    out.push({
      kind: 'missing_ours',
      providerTransactionId: p.storeTransactionId,
      transactionId: null,
      ours: null,
      theirs: { product_id: p.productId, purchased_at: p.purchasedAt, sandbox: p.sandbox },
    });
  }
  return out;
};

const chargesOf = async (
  deps: ReconcileDeps,
  provider: ReconcileProvider,
  range: { from: Date; to: Date },
  onlyUsers: readonly string[] | undefined,
): Promise<OurCharge[]> => {
  const members = onlyUsers ? `{${onlyUsers.join(',')}}` : null;
  return deps.database.sql<OurCharge[]>`
    SELECT t.id::text AS id, t.user_id::text AS user_id, t.provider_transaction_id,
           t.idempotency_key, t.status::text AS status, t.amount_usd_cents::int AS amount,
           pr.kind = 'one_off' AS one_off, pc.provider_product_id AS store_product_id,
           t.occurred_at::text AS occurred_at
      FROM transactions t
      JOIN products pr ON pr.id = t.product_id
      JOIN prices pc ON pc.id = t.price_id
     WHERE t.provider = ${provider}::payment_provider_t
       AND t.kind::text = ANY(${CHARGE_KINDS}::text[])
       AND t.occurred_at >= ${range.from.toISOString()}::timestamptz
       AND t.occurred_at < ${range.to.toISOString()}::timestamptz
       AND (NOT ${deps.productionOnly} OR t.environment = 'production')
       AND (${members}::uuid[] IS NULL OR t.user_id = ANY(${members}::uuid[]))
     ORDER BY t.occurred_at, t.id`;
};

const differencesOf = async (
  deps: ReconcileDeps,
  provider: ReconcileProvider,
  charges: OurCharge[],
  range: { from: Date; to: Date },
): Promise<Difference[]> => {
  if (provider === 'flutterwave') return flutterwaveDifferences(deps.flutterwave!, charges);
  const byMember = new Map<string, OurCharge[]>();
  for (const c of charges) byMember.set(c.user_id, [...(byMember.get(c.user_id) ?? []), c]);
  const out: Difference[] = [];
  for (const [member, own] of byMember) {
    const subscriber = await deps.revenueCat!.subscriber(member);
    out.push(...storeDifferences(provider, own, subscriber, range, deps.productionOnly));
  }
  return out;
};

const reconcileProvider = async (
  deps: ReconcileDeps,
  provider: ReconcileProvider,
  range: { from: Date; to: Date },
  onlyUsers: readonly string[] | undefined,
): Promise<ProviderResult> => {
  const client = provider === 'flutterwave' ? deps.flutterwave : deps.revenueCat;
  if (!client) return { provider, state: 'not_configured' };
  const { database } = deps;
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  // One run per provider and day: a completed or running one is not repeated (a failed one is).
  // Tests scope their members, so they never meet the shared day's run.
  if (!onlyUsers) {
    const [done] = await database.sql<{ id: string }[]>`
      SELECT id::text AS id FROM reconciliation_runs
       WHERE provider = ${provider}::payment_provider_t AND run_by IS NULL
         AND range_from = ${from}::timestamptz AND range_to = ${to}::timestamptz
         AND status IN ('running', 'completed')
       LIMIT 1`;
    if (done) return { provider, state: 'already_run' };
  }
  const [run] = await database.sql<{ id: string }[]>`
    INSERT INTO reconciliation_runs (provider, range_from, range_to)
    VALUES (${provider}::payment_provider_t, ${from}::timestamptz, ${to}::timestamptz)
    RETURNING id::text AS id`;
  const runId = run!.id;
  let differences: Difference[];
  let charges: OurCharge[];
  try {
    charges = await chargesOf(deps, provider, range, onlyUsers);
    differences = await differencesOf(deps, provider, charges, range);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    await database.sql`
      UPDATE reconciliation_runs SET status = 'failed', error = ${name}, finished_at = now()
       WHERE id = ${runId}::uuid`;
    return { provider, state: 'failed', runId, error: name };
  }

  const counts: Record<ItemKind, number> = {
    missing_ours: 0,
    missing_provider: 0,
    amount_mismatch: 0,
    status_mismatch: 0,
  };
  let resolved = 0;
  await database.sql.begin(async (tx) => {
    for (const d of differences) {
      counts[d.kind] += 1;
      await tx`
        INSERT INTO reconciliation_items (first_run_id, last_seen_run_id, provider, kind,
                                          provider_transaction_id, transaction_id, ours, theirs)
        VALUES (${runId}::uuid, ${runId}::uuid, ${provider}::payment_provider_t, ${d.kind},
                ${d.providerTransactionId}, ${d.transactionId}::uuid,
                ${d.ours === null ? null : JSON.stringify(d.ours)}::jsonb,
                ${d.theirs === null ? null : JSON.stringify(d.theirs)}::jsonb)
        ON CONFLICT (provider, kind, provider_transaction_id) DO UPDATE
           SET last_seen_run_id = EXCLUDED.last_seen_run_id, ours = EXCLUDED.ours,
               theirs = EXCLUDED.theirs,
               transaction_id = COALESCE(EXCLUDED.transaction_id, reconciliation_items.transaction_id),
               status = CASE WHEN reconciliation_items.status = 'resolved' THEN 'open'
                             ELSE reconciliation_items.status END`;
    }
    // Checked this run and no longer different: an open item is resolved (an explained one keeps
    // its admin's note).
    const checked = charges.map((c) => c.provider_transaction_id);
    const still = differences.map((d) => `${d.kind}:${d.providerTransactionId}`);
    const done = await tx<{ id: string }[]>`
      UPDATE reconciliation_items SET last_seen_run_id = ${runId}::uuid, status = 'resolved'
       WHERE provider = ${provider}::payment_provider_t AND status = 'open'
         AND provider_transaction_id = ANY(${`{${checked.map((v) => JSON.stringify(v)).join(',')}}`}::text[])
         AND NOT (kind || ':' || provider_transaction_id = ANY(${`{${still.map((v) => JSON.stringify(v)).join(',')}}`}::text[]))
      RETURNING id::text AS id`;
    resolved = done.length;
    await tx`
      UPDATE reconciliation_runs
         SET status = 'completed', finished_at = now(),
             matched = ${charges.length - counts.missing_provider - counts.amount_mismatch - counts.status_mismatch},
             missing_ours = ${counts.missing_ours}, missing_provider = ${counts.missing_provider},
             amount_mismatch = ${counts.amount_mismatch}, status_mismatch = ${counts.status_mismatch},
             items = ${JSON.stringify(
               differences.map((d) => ({
                 kind: d.kind,
                 provider_transaction_id: d.providerTransactionId,
                 ours: d.ours,
                 theirs: d.theirs,
               })),
             )}::jsonb
       WHERE id = ${runId}::uuid`;
  });
  return { provider, state: 'completed', runId, items: differences.length, resolved };
};

export const runBillingReconcile = async (
  deps: ReconcileDeps,
  {
    now: clock = () => new Date(),
    providers = RECONCILE_PROVIDERS,
    onlyUsers,
  }: {
    now?: () => Date;
    providers?: readonly ReconcileProvider[];
    /** Tests only: these members' charges and no others (the suites share a database). */
    onlyUsers?: readonly string[];
  } = {},
): Promise<ProviderResult[]> => {
  const range = rangeOf(clock());
  const results: ProviderResult[] = [];
  for (const provider of providers) {
    results.push(await reconcileProvider(deps, provider, range, onlyUsers));
  }
  // P-1086 (TRX-862; P-1082 #12): a failed run alerts at once, by its run id, once.
  if (deps.notifier) {
    const failed = results.flatMap((r) => (r.state === 'failed' ? [r.runId] : []));
    await raiseStuckItems(deps.notifier, 'billing.reconcile', failed, deps.logger);
  }
  return results;
};
