import {
  constantTimeEqual,
  type ParsedWebhook,
  type WebhookRequest,
  type WebhookVendor,
} from '../../../platform/webhooks';

// The Flutterwave webhook port (MOD-10-API-04a, P-0512; plan §4.1 "Webhooks"; TRX-302).
// Flutterwave sends the project's secret hash in `verif-hash`; the intake checks it before any
// write and stores each event once. Nothing in the body is believed: `billing.sync` asks
// Flutterwave about the payment again before applying it.

/** The Flutterwave events this task processes; any other is stored as ignored. */
export const FLUTTERWAVE_EVENT_TYPES = ['charge.completed'] as const;
const handled = new Set<string>(FLUTTERWAVE_EVENT_TYPES);

/** `secret` is `FLUTTERWAVE_WEBHOOK_HASH`; empty, the route answers 503 and stores nothing. */
export const createFlutterwaveWebhookVendor = ({ secret }: { secret: string }): WebhookVendor => ({
  provider: 'flutterwave',
  path: 'flutterwave',
  available: () => secret.length > 0,
  verify: ({ headers }: WebhookRequest) => {
    const given = headers.get('verif-hash');
    return secret.length > 0 && given !== null && constantTimeEqual(given, secret);
  },
  parse: ({ rawBody }: WebhookRequest): ParsedWebhook | null => {
    const body = JSON.parse(new TextDecoder().decode(rawBody)) as {
      event?: unknown;
      data?: { id?: unknown; tx_ref?: unknown };
    };
    const id = body.data?.id;
    if (typeof body.event !== 'string' || (typeof id !== 'number' && typeof id !== 'string')) {
      return null;
    }
    if (typeof body.data?.tx_ref !== 'string') return null;
    return { eventId: `${body.event}:${String(id)}`, eventType: body.event, payload: body };
  },
  handles: (type) => handled.has(type),
});
