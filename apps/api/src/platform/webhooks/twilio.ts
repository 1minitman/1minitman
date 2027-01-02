import { createHmac } from 'node:crypto';

// Twilio's request signature, shared by every Twilio route (`/webhooks/twilio-sms`, MOD-13;
// `/webhooks/twilio-status`, P-1490). Twilio signs a form post in `X-Twilio-Signature`: base64
// HMAC-SHA1, keyed with the account's auth token, of the URL exactly as Twilio calls it followed by
// every form field, sorted by name, as name then value. The URL is always the configured public
// one (`PUBLIC_API_URL`), never one rebuilt from the request's Host header.

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Twilio's signature of a form post: the URL, then each field sorted by name as name + value. */
export const twilioSignature = (authToken: string, url: string, form: URLSearchParams): string => {
  const fields = [...form.entries()].sort(([a, x], [b, y]) => byCode(a, b) || byCode(x, y));
  const data = fields.reduce((acc, [name, value]) => acc + name + value, url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
};

/** The form Twilio posts, read from the raw body. */
export const twilioFormOf = (rawBody: Uint8Array) =>
  new URLSearchParams(new TextDecoder().decode(rawBody));
