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

const BASE = 'https://api.flutterwave.com/v3';

type Raw = Record<string, unknown>;

export interface FlutterwaveSubscriptionControl {
  /** Re-activates a deactivated subscription; done already counts (the customer's active list). */
  activateSubscription(subscriptionId: string, customerEmail?: string | null): Promise<void>;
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
  /** Whether the customer's active subscriptions include this one (at most 10 pages). */
  const alreadyActive = async (subscriptionId: string, email: string) => {
    for (let page = 1; page <= 10; page += 1) {
      const res = await call(
        `/subscriptions?email=${encodeURIComponent(email)}&status=active&page=${page}`,
      );
      if (!res.ok) return false;
      const body = (await res.json().catch(() => null)) as {
        data?: unknown;
        meta?: { page_info?: { total_pages?: unknown } };
      } | null;
      const items = Array.isArray(body?.data) ? (body.data as Raw[]) : [];
      if (items.some((item) => String(item.id) === subscriptionId)) return true;
      const pages = Number(body?.meta?.page_info?.total_pages ?? 1);
      if (!(page < pages)) return false;
    }
    return false;
  };
  return {
    async activateSubscription(subscriptionId, customerEmail) {
      // Flutterwave's subscription ids are integers; anything else was never theirs.
      if (!/^[0-9]+$/.test(subscriptionId)) throw new FlutterwaveQueryError(404);
      const res = await call(`/subscriptions/${subscriptionId}/activate`, { method: 'PUT' });
      if (res.ok) return;
      if (customerEmail && (await alreadyActive(subscriptionId, customerEmail))) return;
      throw new FlutterwaveQueryError(res.status);
    },
  };
};
