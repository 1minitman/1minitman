import { createHmac } from 'node:crypto';
import type { Logger } from '../../../platform/logger';
import {
  constantTimeEqual,
  unconfiguredVendor,
  type WebhookIntake,
  type WebhookVendor,
} from '../../../platform/webhooks';

// `/webhooks/twilio-sms` (MOD-13-API-07, P-0586, TRX-371): a trusted contact's reply by SMS
// (rule 15). Twilio posts the inbound message as a form and signs it in `X-Twilio-Signature`:
// base64 HMAC-SHA1, keyed with the account's auth token, of the URL exactly as Twilio calls it
// followed by every form field, sorted by name, as name then value. The stored payload keeps only
// the sender's number and the reply's class (`yes`, `stop`, `other`); the text is never stored
// (rule 28, the table's "bodies are not stored"). The worker applies it (`take_trusted_reply()`).

export const TWILIO_SMS_WEBHOOK_PATH = 'twilio-sms';

/** The whole message, trimmed and in any case (api-coordinator, 15 Dec 2026). */
export const YES_REPLIES: readonly string[] = ['YES', 'Y'];
export const STOP_REPLIES: readonly string[] = [
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
];

export type TrustedReply = 'yes' | 'stop' | 'other';

export const classifyReply = (body: string): TrustedReply => {
  const word = body.trim().toUpperCase();
  if (YES_REPLIES.includes(word)) return 'yes';
  if (STOP_REPLIES.includes(word)) return 'stop';
  return 'other';
};

const E164 = /^\+[1-9][0-9]{6,14}$/;
const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Twilio's signature of a form post: the URL, then each field sorted by name as name + value. */
export const twilioSignature = (authToken: string, url: string, form: URLSearchParams): string => {
  const fields = [...form.entries()].sort(([a, x], [b, y]) => byCode(a, b) || byCode(x, y));
  const data = fields.reduce((acc, [name, value]) => acc + name + value, url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
};

const formOf = (rawBody: Uint8Array) => new URLSearchParams(new TextDecoder().decode(rawBody));

export interface TwilioSmsWebhookOptions {
  /** `TWILIO_AUTH_TOKEN`. */
  authToken: string;
  /** `PUBLIC_API_URL`: the API's public origin, as Twilio's number is configured to call it. */
  publicApiUrl: string;
}

export const createTwilioSmsWebhookVendor = (options: TwilioSmsWebhookOptions): WebhookVendor => {
  if (options.authToken.length === 0) throw new Error('TWILIO_AUTH_TOKEN must not be empty');
  if (!URL.canParse(options.publicApiUrl)) throw new Error('PUBLIC_API_URL must be a URL');
  const url = `${options.publicApiUrl.replace(/\/+$/, '')}/webhooks/${TWILIO_SMS_WEBHOOK_PATH}`;

  return {
    provider: 'twilio',
    path: TWILIO_SMS_WEBHOOK_PATH,
    verify: ({ rawBody, headers }) => {
      const given = headers.get('x-twilio-signature');
      if (!given) return false;
      return constantTimeEqual(
        given.trim(),
        twilioSignature(options.authToken, url, formOf(rawBody)),
      );
    },
    parse: ({ rawBody }) => {
      const form = formOf(rawBody);
      const sid = form.get('MessageSid') ?? '';
      const from = form.get('From') ?? '';
      if (!MESSAGE_SID.test(sid)) return null;
      const reply = classifyReply(form.get('Body') ?? '');
      // A sender that is not a phone number (a short code, a name) can be no trusted contact:
      // stored as ignored, without the sender.
      if (!E164.test(from))
        return { eventId: sid, eventType: 'sms.inbound_other', payload: { reply } };
      return { eventId: sid, eventType: 'sms.inbound', payload: { from, reply } };
    },
    handles: (eventType) => eventType === 'sms.inbound',
  };
};

/**
 * Registers `/webhooks/twilio-sms`: on only with Twilio's auth token and the API's public URL (the
 * signature covers the full URL). Without either the route answers the same 503 as every
 * unconfigured vendor (P-1038, L9), so Twilio retries and nothing unsigned is ever taken; the
 * missing names are logged once at start outside local, never a value.
 */
export const registerTwilioSmsWebhook = ({
  env,
  webhooks,
  logger,
}: {
  env: { APP_ENV: string; TWILIO_AUTH_TOKEN?: string; PUBLIC_API_URL?: string };
  webhooks: WebhookIntake;
  logger: Logger;
}): void => {
  if (env.TWILIO_AUTH_TOKEN && env.PUBLIC_API_URL) {
    webhooks.register(
      createTwilioSmsWebhookVendor({
        authToken: env.TWILIO_AUTH_TOKEN,
        publicApiUrl: env.PUBLIC_API_URL,
      }),
    );
    return;
  }
  webhooks.register(unconfiguredVendor('twilio', TWILIO_SMS_WEBHOOK_PATH));
  if (env.APP_ENV !== 'local') {
    logger.warn('trusted-contact replies are off: Twilio webhook not configured', {
      missing: [
        ...(env.TWILIO_AUTH_TOKEN ? [] : ['TWILIO_AUTH_TOKEN']),
        ...(env.PUBLIC_API_URL ? [] : ['PUBLIC_API_URL']),
      ],
    });
  }
};
