import {
  constantTimeEqual,
  type ParsedWebhook,
  type WebhookRequest,
  type WebhookVendor,
} from '../../../platform/webhooks';

// The RevenueCat webhook port (MOD-10-API-03, P-0508; plan §4.2 "Events used", rule 3; TRX-296).
// RevenueCat sends the Authorization value set on the project's webhook integration; the body is
// `{ "api_version": …, "event": { "id": …, "type": …, … } }`. The intake checks the value before
// any write, stores each event once on `(provider, event_id)`, and `billing.sync` (worker)
// processes it after re-querying the subscriber.

/** The RevenueCat event types MOD-10 processes [TR §12]; any other is stored as ignored. */
export const REVENUECAT_EVENT_TYPES = [
  'INITIAL_PURCHASE',
  'RENEWAL',
  'PRODUCT_CHANGE',
  'CANCELLATION',
  'UNCANCELLATION',
  'BILLING_ISSUE',
  'EXPIRATION',
  'NON_RENEWING_PURCHASE',
  'REFUND',
  'SUBSCRIPTION_PAUSED',
  'TRANSFER',
] as const;

const handled = new Set<string>(REVENUECAT_EVENT_TYPES);

/**
 * `secret` is `REVENUECAT_WEBHOOK_AUTH`. Empty, the port is not available: the route answers 503
 * and stores nothing (GAP-MOD10-25), so no event is ever accepted unverified.
 */
export const createRevenueCatWebhookVendor = ({ secret }: { secret: string }): WebhookVendor => ({
  provider: 'revenuecat',
  path: 'revenuecat',
  available: () => secret.length > 0,
  verify: ({ headers }: WebhookRequest) => {
    const given = headers.get('authorization');
    return secret.length > 0 && given !== null && constantTimeEqual(given, secret);
  },
  parse: ({ rawBody }: WebhookRequest): ParsedWebhook | null => {
    const body = JSON.parse(new TextDecoder().decode(rawBody)) as { event?: unknown };
    const event = body.event as { id?: unknown; type?: unknown } | undefined;
    if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') return null;
    return { eventId: event.id, eventType: event.type, payload: body };
  },
  handles: (type) => handled.has(type),
});
