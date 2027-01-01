import {
  FLUTTERWAVE_TIMEOUT_MS,
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
} from './client';
import { timeoutFor, type TimeoutOption } from '../timeout';

// Re-activating a Flutterwave subscription (MOD-10-API-09, P-0522, TRX-310): MOD-05's suspension
// pause cancels the plan at Flutterwave (it has no pause) and the lift re-activates it (rule 12).
// Its own small interface, beside the client's cancelSubscription, so the client's hand-written
// fakes stay as they are (web-bill-portal, 14 Dec 2026). When Flutterwave next charges after a long
// deactivation is not documented: verify in sandbox (GAP-MOD10-75).
//
// P-1026 (TRX-802; coordinator, 25 Dec 2026): never activate blind. What activating a subscription
// that is already active does is not documented either, and the call runs inside billing.sync's
// transaction, so a commit lost after it would send it again on the retry. The customer's active
// list is read first: a subscription already there is done with no call; one that cannot be
// checked (no address, the list failing or too long to read) fails the attempt for a retry, and
// the job alerts once its retries are used up.

const BASE = 'https://api.flutterwave.com/v3';

type Raw = Record<string, unknown>;

export interface FlutterwaveSubscriptionControl {
  /**
   * Re-activates a deactivated subscription, after checking the customer's active list: already
   * there counts as done with no call. Without an address to check with, or when the list cannot
   * be read, it throws FlutterwaveUncheckedError and nothing is sent.
   */
  activateSubscription(
    subscriptionId: string,
    customerEmail?: string | null,
    /** P-1407 (TRX-1182): as `FlutterwaveClient.cancelSubscription`'s. Not sent. */
    decidedOn?: string,
  ): Promise<void>;
}

/** Whether a subscription is already active could not be checked, so it was not activated. */
export class FlutterwaveUncheckedError extends Error {
  override readonly name = 'FlutterwaveUncheckedError';
  constructor(readonly reason: 'no_address' | 'list_failed' | 'list_too_long') {
    super(`Flutterwave subscription not activated: ${reason}`);
  }
}

export const createFlutterwaveSubscriptionControl = ({
  secretKey,
  fetch: fetcher = fetch,
  timeoutMs,
}: {
  secretKey: string;
  fetch?: typeof fetch;
  /** The timeout of one call, or a reader of `vendors.flutterwave.timeout_ms` (P-1005). */
  timeoutMs?: TimeoutOption;
}): FlutterwaveSubscriptionControl => {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!secretKey) throw new FlutterwaveUnavailableError('FLUTTERWAVE_SECRET_KEY is not set');
    const ms = await timeoutFor(timeoutMs, FLUTTERWAVE_TIMEOUT_MS);
    try {
      return await fetcher(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${secretKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(ms),
      });
    } catch {
      throw new FlutterwaveQueryError(0);
    }
  };
  /** Whether the customer's active subscriptions include this one (at most 10 pages); throws when it cannot tell. */
  const alreadyActive = async (subscriptionId: string, email: string) => {
    for (let page = 1; page <= 10; page += 1) {
      const res = await call(
        `/subscriptions?email=${encodeURIComponent(email)}&status=active&page=${page}`,
      ).catch(() => null);
      if (!res?.ok) throw new FlutterwaveUncheckedError('list_failed');
      const body = (await res.json().catch(() => null)) as {
        data?: unknown;
        meta?: { page_info?: { total_pages?: unknown } };
      } | null;
      const items = Array.isArray(body?.data) ? (body.data as Raw[]) : [];
      if (items.some((item) => String(item.id) === subscriptionId)) return true;
      const pages = Number(body?.meta?.page_info?.total_pages ?? 1);
      if (!(page < pages)) return false;
    }
    throw new FlutterwaveUncheckedError('list_too_long');
  };
  return {
    async activateSubscription(subscriptionId, customerEmail) {
      // Flutterwave's subscription ids are integers; anything else was never theirs.
      if (!/^[0-9]+$/.test(subscriptionId)) throw new FlutterwaveQueryError(404);
      if (!secretKey) throw new FlutterwaveUnavailableError('FLUTTERWAVE_SECRET_KEY is not set');
      if (!customerEmail) throw new FlutterwaveUncheckedError('no_address');
      if (await alreadyActive(subscriptionId, customerEmail)) return;
      const res = await call(`/subscriptions/${subscriptionId}/activate`, { method: 'PUT' });
      if (res.ok) return;
      throw new FlutterwaveQueryError(res.status);
    },
  };
};
