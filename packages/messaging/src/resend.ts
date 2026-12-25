import { isRecord, sendTimeoutOf, type SendTimeout, postJson, trimTrailingSlashes } from './http';
import { SenderError, type EmailSender } from './ports';

export const RESEND_PROVIDER = 'resend';
export const RESEND_API_URL = 'https://api.resend.com';

export interface ResendConfig {
  /** `RESEND_API_KEY`. */
  apiKey: string;
  /** `EMAIL_FROM`: `Name <address@domain>` on a domain verified at Resend. */
  from: string;
  /** The timeout of one call, or a reader of `vendors.default.timeout_ms` (P-1005). */
  timeoutMs?: SendTimeout;
  /** The local stand-in's address in tests. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** The longest `Idempotency-Key` Resend accepts. */
const IDEMPOTENCY_KEY_MAX = 256;

/** `EmailSender` on Resend's `POST /emails` [OD-06]. */
export const createResendEmailSender = (config: ResendConfig): EmailSender => {
  const baseUrl = trimTrailingSlashes(config.baseUrl ?? RESEND_API_URL);
  return {
    provider: RESEND_PROVIDER,
    send: async (message, options = {}) => {
      if (message.idempotencyKey !== undefined) {
        const length = message.idempotencyKey.length;
        if (length === 0 || length > IDEMPOTENCY_KEY_MAX) {
          throw new Error(`idempotencyKey must be 1 to ${IDEMPOTENCY_KEY_MAX} characters`);
        }
      }
      const answer = await postJson({
        provider: RESEND_PROVIDER,
        url: `${baseUrl}/emails`,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          ...(message.idempotencyKey ? { 'idempotency-key': message.idempotencyKey } : {}),
        },
        body: {
          from: config.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html === undefined ? {} : { html: message.html }),
          ...(message.headers === undefined ? {} : { headers: message.headers }),
        },
        timeoutMs: await sendTimeoutOf(config.timeoutMs),
        signal: options.signal,
        fetch: config.fetch,
      });
      if (!isRecord(answer) || typeof answer.id !== 'string' || answer.id.length === 0) {
        // Accepted without an id: nothing to match a bounce to, so the caller retries on its key.
        throw new SenderError(RESEND_PROVIDER, 'unavailable', { status: 200 });
      }
      return { provider: RESEND_PROVIDER, providerMessageId: answer.id };
    },
  };
};
