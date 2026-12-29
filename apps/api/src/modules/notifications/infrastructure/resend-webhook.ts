import { createHmac } from 'node:crypto';
import { constantTimeEqual, type WebhookVendor } from '../../../platform/webhooks';

// `/webhooks/resend` [TR §8.2], [TR §12]: bounces and complaints. Resend signs its webhooks with
// Svix: the headers `svix-id`, `svix-timestamp` and `svix-signature`, where the signature is
// HMAC-SHA256 over `<id>.<timestamp>.<raw body>` with the endpoint's signing secret
// (`whsec_<base64 key>`), base64, listed as `v1,<signature>` (several, space-separated, while a
// secret is being rotated).

/** The events this module processes: each one adds an `email_suppressions` row (MOD-11 rule 13). */
export const RESEND_HANDLED_EVENTS = ['email.bounced', 'email.complained'] as const;

/** A signed request older or newer than this is refused, so a captured one cannot be replayed. */
export const RESEND_TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

const SECRET_PREFIX = 'whsec_';

const signingKey = (secret: string): Buffer | null => {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64');
  return key.length > 0 ? key : null;
};

/** `/webhooks/resend`. */
export const RESEND_WEBHOOK_PATH = 'resend';

export interface ResendWebhookOptions {
  /** `RESEND_WEBHOOK_SECRET`: the signing secret of the webhook endpoint, `whsec_…`. */
  secret: string;
  now?: () => Date;
}

export const createResendWebhookVendor = (options: ResendWebhookOptions): WebhookVendor => {
  const key = signingKey(options.secret);
  if (!key) throw new Error('RESEND_WEBHOOK_SECRET must be a Resend signing secret (whsec_…)');
  const now = options.now ?? (() => new Date());

  return {
    provider: 'resend',
    path: RESEND_WEBHOOK_PATH,
    verify: ({ rawBody, headers }) => {
      const id = headers.get('svix-id');
      const timestamp = headers.get('svix-timestamp');
      const signatures = headers.get('svix-signature');
      if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) return false;
      const age = Math.abs(now().getTime() / 1000 - Number(timestamp));
      if (age > RESEND_TIMESTAMP_TOLERANCE_SECONDS) return false;
      const expected = createHmac('sha256', key)
        .update(`${id}.${timestamp}.`)
        .update(rawBody)
        .digest('base64');
      return signatures
        .split(' ')
        .some((entry) => entry.startsWith('v1,') && constantTimeEqual(entry.slice(3), expected));
    },
    parse: ({ rawBody, headers }) => {
      // The Svix message id is the same on every retry of one event, so it refuses a duplicate.
      const eventId = headers.get('svix-id');
      const body = JSON.parse(new TextDecoder().decode(rawBody)) as Record<string, unknown> | null;
      if (!eventId || !body || typeof body !== 'object' || typeof body.type !== 'string') {
        return null;
      }
      return { eventId, eventType: body.type, payload: body };
    },
    handles: (eventType) => (RESEND_HANDLED_EVENTS as readonly string[]).includes(eventType),
  };
};
