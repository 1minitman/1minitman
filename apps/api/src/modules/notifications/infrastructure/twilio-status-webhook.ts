import type { Logger } from '../../../platform/logger';
import {
  constantTimeEqual,
  twilioFormOf,
  twilioSignature,
  unconfiguredVendor,
  type WebhookIntake,
  type WebhookVendor,
} from '../../../platform/webhooks';

// `/webhooks/twilio-status` (P-1490, TRX-1265; GAP-MOD18-12): Twilio's status callback for a
// message we sent, set as `StatusCallback` on each send. The worker turns a final status into a
// one-time code's `otp_challenges.delivered_at` or `delivery_failed_at`, for the launch measure
// "OTP delivery success" (migration 0278).
//
// Rules (api-coordinator, 2 Jan 2027):
// - Fail closed. Without TWILIO_AUTH_TOKEN or PUBLIC_API_URL the route answers the 503 of every
//   unconfigured vendor and stores nothing. A missing or wrong signature is refused with 401 and
//   its body is never stored. The signature is checked against the configured public URL, never
//   one rebuilt from the request's Host header.
// - No phone number is stored. Twilio posts `To` and `From`; the stored payload keeps only the
//   message SID, its status and Twilio's error code. The event's time is the row's `received_at`.
// - The route counts against `webhooks.inbound` like every vendor route (`mountWebhookRoutes`).
//
// Which statuses count (coordinator, 2 Jan 2027): `delivered`, and WhatsApp's `read`, are
// delivered; `undelivered` and `failed` are failed. Every other status Twilio reports (`queued`,
// `sent`, ...) is stored as ignored.

export const TWILIO_STATUS_WEBHOOK_PATH = 'twilio-status';

/** The final statuses the worker applies (`sms.status.<status>`). */
export const TWILIO_FINAL_STATUSES = ['delivered', 'read', 'undelivered', 'failed'] as const;

/** Every status Twilio documents for a message; anything else is not a readable event. */
const TWILIO_STATUSES: readonly string[] = [
  'accepted',
  'scheduled',
  'canceled',
  'queued',
  'sending',
  'sent',
  'failed',
  'delivered',
  'undelivered',
  'receiving',
  'received',
  'read',
  'partially_delivered',
];

const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;
const ERROR_CODE = /^[0-9]{1,6}$/;

/** `StatusCallback`: the public URL Twilio calls, and the one the signature covers. */
export const twilioStatusCallbackUrl = (publicApiUrl: string) =>
  `${publicApiUrl.replace(/\/+$/, '')}/webhooks/${TWILIO_STATUS_WEBHOOK_PATH}`;

export interface TwilioStatusWebhookOptions {
  /** `TWILIO_AUTH_TOKEN`. */
  authToken: string;
  /** `PUBLIC_API_URL`: the API's public origin, as the `StatusCallback` names it. */
  publicApiUrl: string;
}

export const createTwilioStatusWebhookVendor = (
  options: TwilioStatusWebhookOptions,
): WebhookVendor => {
  if (options.authToken.length === 0) throw new Error('TWILIO_AUTH_TOKEN must not be empty');
  if (!URL.canParse(options.publicApiUrl)) throw new Error('PUBLIC_API_URL must be a URL');
  const url = twilioStatusCallbackUrl(options.publicApiUrl);

  return {
    provider: 'twilio',
    path: TWILIO_STATUS_WEBHOOK_PATH,
    verify: ({ rawBody, headers }) => {
      const given = headers.get('x-twilio-signature');
      if (!given) return false;
      return constantTimeEqual(
        given.trim(),
        twilioSignature(options.authToken, url, twilioFormOf(rawBody)),
      );
    },
    parse: ({ rawBody }) => {
      const form = twilioFormOf(rawBody);
      const sid = form.get('MessageSid') ?? '';
      const status = (form.get('MessageStatus') ?? '').trim().toLowerCase();
      if (!MESSAGE_SID.test(sid) || !TWILIO_STATUSES.includes(status)) return null;
      const code = (form.get('ErrorCode') ?? '').trim();
      // Only these three fields: never `To`, `From` or the text.
      const payload = { sid, status, error_code: ERROR_CODE.test(code) ? code : null };
      return { eventId: `${sid}:${status}`, eventType: `sms.status.${status}`, payload };
    },
    handles: (eventType) =>
      (TWILIO_FINAL_STATUSES as readonly string[]).some(
        (status) => eventType === `sms.status.${status}`,
      ),
  };
};

/**
 * Registers `/webhooks/twilio-status`: on only with Twilio's auth token and the API's public URL.
 * Without either the route answers the same 503 as every unconfigured vendor (P-1038, L9) and
 * stores nothing; the missing names are logged once at start outside local, never a value.
 */
export const registerTwilioStatusWebhook = ({
  env,
  webhooks,
  logger,
}: {
  env: { APP_ENV: string; TWILIO_AUTH_TOKEN?: string; PUBLIC_API_URL?: string };
  webhooks: WebhookIntake;
  logger: Logger;
}): void => {
  if (env.TWILIO_AUTH_TOKEN && env.PUBLIC_API_URL && URL.canParse(env.PUBLIC_API_URL)) {
    webhooks.register(
      createTwilioStatusWebhookVendor({
        authToken: env.TWILIO_AUTH_TOKEN,
        publicApiUrl: env.PUBLIC_API_URL,
      }),
    );
    return;
  }
  webhooks.register(unconfiguredVendor('twilio', TWILIO_STATUS_WEBHOOK_PATH));
  if (env.APP_ENV !== 'local' && env.TWILIO_AUTH_TOKEN) {
    logger.warn('SMS delivery receipts are off: Twilio status webhook not configured', {
      missing: ['PUBLIC_API_URL'],
    });
  }
};
