import { INTERNAL_EVENT_PREFIXES, isInternalSource } from '@1minitman/db';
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

/** The prefix of the verify route's hand-off rows (`verify:<tx_ref>`). */
export const VERIFY_EVENT_PREFIX = 'verify:';

/**
 * Every id form our own hand-offs take (P-1036: the shared list in `@1minitman/db`, so the intake,
 * this port and `billing.sync` never drift).
 */
export const HAND_OFF_PREFIXES = INTERNAL_EVENT_PREFIXES;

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
      source?: unknown;
    };
    // P-1036 (TRX-812): an outside body never names one of our hand-offs (`billing.sync` acts on
    // `source` for those), whatever its signature.
    if (isInternalSource(body.source)) return null;
    const id = body.data?.id;
    if (typeof body.event !== 'string' || (typeof id !== 'number' && typeof id !== 'string')) {
      return null;
    }
    // P-1292 (TRX-1066; GAP-MOD10-124): a recurring charge may carry no reference of ours, or none
    // at all; it is stored and `billing.sync` verifies it by Flutterwave's transaction id.
    const eventId = `${body.event}:${String(id)}`;
    // The hand-off ids are the API's own rows: an outside body never takes one, so it cannot hold
    // a member's reference or subscription ahead of the hand-off.
    if (HAND_OFF_PREFIXES.some((prefix) => eventId.startsWith(prefix))) return null;
    return { eventId, eventType: body.event, payload: body };
  },
  handles: (type) => handled.has(type),
});
