import { createHmac } from 'node:crypto';
import { constantTimeEqual, type WebhookVendor } from '../../../platform/webhooks';

// `/webhooks/termii` [TR §8.2], [TR §12]: SMS delivery receipts, stored as `ignored` (P-1038).
// Termii signs each event in the `X-Termii-Signature` header: HMAC-SHA512 of the raw body with
// the account's secret key, hex.
// The body names the message (`message_id`) and its new `status`. Termii gives no event id, so
// the stored id is `<message_id>:<status>`: one row per message and status, and a re-sent
// receipt is a duplicate (GAP-MOD11-11: to be confirmed against a real receipt on staging).

const slug = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** `/webhooks/termii`. */
export const TERMII_WEBHOOK_PATH = 'termii';

export interface TermiiWebhookOptions {
  /** `TERMII_SECRET_KEY`: the account's secret key, not the API key. */
  secretKey: string;
}

export const createTermiiWebhookVendor = (options: TermiiWebhookOptions): WebhookVendor => {
  if (options.secretKey.length === 0) throw new Error('TERMII_SECRET_KEY must not be empty');

  return {
    provider: 'termii',
    path: TERMII_WEBHOOK_PATH,
    verify: ({ rawBody, headers }) => {
      const given = headers.get('x-termii-signature');
      if (!given) return false;
      const expected = createHmac('sha512', options.secretKey).update(rawBody).digest('hex');
      return constantTimeEqual(given.trim().toLowerCase(), expected);
    },
    parse: ({ rawBody }) => {
      const body = JSON.parse(new TextDecoder().decode(rawBody)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return null;
      const { message_id: messageId, status } = body;
      if (typeof messageId !== 'string' || typeof status !== 'string') return null;
      const state = slug(status);
      if (messageId.length === 0 || state.length === 0) return null;
      return { eventId: `${messageId}:${state}`, eventType: `sms.${state}`, payload: body };
    },
    // P-1038 (TRX-814, L2): nothing consumes a delivery receipt yet (no worker reads Termii
    // rows), so a verified receipt is stored as `ignored`, never `received`: a `received` row
    // nobody takes would wait forever and read as a backlog on the health board.
    handles: () => false,
  };
};
