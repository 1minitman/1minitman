import { timeoutFor, type TimeoutOption } from '../timeout';

// RevenueCat's subscriber record, re-read before any access changes (MOD-10-API-03, P-0508; plan
// §4.3 rule 3; TRX-296). The webhook says what happened; this record says what is true now.
// REST v1 `GET /v1/subscribers/{app_user_id}` with the project's secret key.

/** One store subscription as RevenueCat reports it (dates ISO 8601). */
export interface ProviderSubscription {
  purchasedAt: string;
  expiresAt: string | null;
  periodType: 'normal' | 'trial' | 'intro';
  store: string;
  sandbox: boolean;
  unsubscribedAt: string | null;
  billingIssueAt: string | null;
  gracePeriodExpiresAt: string | null;
  refundedAt: string | null;
  /**
   * P-1039 (TRX-815): while a Google Play subscription is paused, when it resumes
   * (`auto_resume_date`); absent when it is not paused.
   */
  autoResumeAt?: string | null;
}

/** One non-renewing purchase (Black Badge). */
export interface ProviderPurchase {
  storeTransactionId: string;
  purchasedAt: string;
  store: string;
  sandbox: boolean;
}

export interface ProviderSubscriber {
  /** By store product id. */
  subscriptions: Record<string, ProviderSubscription>;
  /** By store product id. */
  purchases: Record<string, ProviderPurchase[]>;
}

export interface RevenueCatClient {
  /** The subscriber now, or null when RevenueCat knows no such app user. */
  subscriber(appUserId: string): Promise<ProviderSubscriber | null>;
}

/** No secret key: nothing can be re-queried, so nothing is granted (rows wait as `received`). */
export class RevenueCatUnavailableError extends Error {
  override readonly name = 'RevenueCatUnavailableError';
}

/** RevenueCat answered with an error or an unreadable body: the event fails and is retried. */
export class RevenueCatQueryError extends Error {
  override readonly name = 'RevenueCatQueryError';
  constructor(readonly status: number) {
    super(`RevenueCat answered ${status}`);
  }
}

const BASE = 'https://api.revenuecat.com/v1';

/**
 * Every call has a timeout (1MM-STD-16 §6): it runs inside a transaction holding a row lock. This
 * one when no `timeoutMs` is given; `vendors.revenuecat.timeout_ms` is seeded at the same value
 * (P-1005, TRX-781; migration 0293).
 */
export const REVENUECAT_TIMEOUT_MS = 5_000;

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * A store transaction id. RevenueCat's v1 sample shows the App Store's as a JSON number; it is read
 * as its decimal string while it is an exact integer, and left out otherwise (GAP-MOD10-53).
 */
const transactionId = (v: unknown): string | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : str(v);

const toSubscription = (raw: Raw): ProviderSubscription | null => {
  const purchasedAt = str(raw.purchase_date);
  if (!purchasedAt) return null;
  const period = raw.period_type;
  const autoResumeAt = str(raw.auto_resume_date);
  return {
    purchasedAt,
    expiresAt: str(raw.expires_date),
    periodType: period === 'trial' || period === 'intro' ? period : 'normal',
    store: str(raw.store) ?? 'unknown',
    sandbox: raw.is_sandbox === true,
    unsubscribedAt: str(raw.unsubscribe_detected_at),
    billingIssueAt: str(raw.billing_issues_detected_at),
    gracePeriodExpiresAt: str(raw.grace_period_expires_date),
    refundedAt: str(raw.refunded_at),
    ...(autoResumeAt ? { autoResumeAt } : {}),
  };
};

const toPurchase = (raw: Raw): ProviderPurchase | null => {
  const storeTransactionId = transactionId(raw.store_transaction_id);
  const purchasedAt = str(raw.purchase_date);
  if (!storeTransactionId || !purchasedAt) return null;
  return {
    storeTransactionId,
    purchasedAt,
    store: str(raw.store) ?? 'unknown',
    sandbox: raw.is_sandbox === true,
  };
};

/** Reads RevenueCat's REST answer into the record above; anything unreadable is left out. */
export const parseSubscriber = (body: unknown): ProviderSubscriber | null => {
  const subscriber = (body as { subscriber?: Raw } | null)?.subscriber;
  if (!subscriber || typeof subscriber !== 'object') return null;
  const subscriptions: Record<string, ProviderSubscription> = {};
  for (const [product, raw] of Object.entries((subscriber.subscriptions ?? {}) as Raw)) {
    const parsed = toSubscription(raw as Raw);
    if (parsed) subscriptions[product] = parsed;
  }
  const purchases: Record<string, ProviderPurchase[]> = {};
  for (const [product, list] of Object.entries((subscriber.non_subscriptions ?? {}) as Raw)) {
    if (!Array.isArray(list)) continue;
    purchases[product] = list
      .map((raw) => toPurchase(raw as Raw))
      .filter((p): p is ProviderPurchase => p !== null);
  }
  return { subscriptions, purchases };
};

/**
 * The HTTP client. `apiKey` is `REVENUECAT_SECRET_API_KEY`; empty, every call throws
 * `RevenueCatUnavailableError` and no request is made. `fetch` is injected so tests never reach
 * the network.
 */
export const createRevenueCatClient = ({
  apiKey,
  fetch: fetcher = fetch,
  timeoutMs,
}: {
  apiKey: string;
  fetch?: typeof fetch;
  /** The timeout of one call, or a reader of `vendors.revenuecat.timeout_ms` (P-1005). */
  timeoutMs?: TimeoutOption;
}): RevenueCatClient => ({
  async subscriber(appUserId) {
    if (!apiKey) throw new RevenueCatUnavailableError('REVENUECAT_SECRET_API_KEY is not set');
    let res: Response;
    try {
      res = await fetcher(`${BASE}/subscribers/${encodeURIComponent(appUserId)}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(await timeoutFor(timeoutMs, REVENUECAT_TIMEOUT_MS)),
      });
    } catch {
      // A timeout, a refused connection or a reset: the event fails and is retried later.
      throw new RevenueCatQueryError(0);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new RevenueCatQueryError(res.status);
    const parsed = parseSubscriber(await res.json().catch(() => null));
    if (!parsed) throw new RevenueCatQueryError(res.status);
    return parsed;
  },
});

/**
 * Google Play refunds through RevenueCat (MOD-10-API-08a, P-0519; rule 13; GAP-MOD10-61): the v1
 * "refund and revoke purchase" call refunds one store transaction and revokes its access, for
 * purchases of the last 365 days. App Store purchases cannot be refunded by us at all.
 */
export interface RevenueCatRefunds {
  refundGooglePurchase(appUserId: string, storeTransactionId: string): Promise<void>;
}

export const createRevenueCatRefunds = ({
  apiKey,
  fetch: fetcher = fetch,
  timeoutMs,
}: {
  apiKey: string;
  fetch?: typeof fetch;
  /** The timeout of one call, or a reader of `vendors.revenuecat.timeout_ms` (P-1005). */
  timeoutMs?: TimeoutOption;
}): RevenueCatRefunds => ({
  async refundGooglePurchase(appUserId, storeTransactionId) {
    if (!apiKey) throw new RevenueCatUnavailableError('REVENUECAT_SECRET_API_KEY is not set');
    let res: Response;
    try {
      res = await fetcher(
        `${BASE}/subscribers/${encodeURIComponent(appUserId)}/transactions/${encodeURIComponent(storeTransactionId)}/refund`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(await timeoutFor(timeoutMs, REVENUECAT_TIMEOUT_MS)),
        },
      );
    } catch {
      throw new RevenueCatQueryError(0);
    }
    if (!res.ok) throw new RevenueCatQueryError(res.status);
  },
});
