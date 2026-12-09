// The sender ports of the notification service (MOD-11 plan section 4.4, slice A) [TR §11].
// Every e-mail and SMS the product sends leaves through one of these two ports: the delivery job
// (`notifications.deliver`, MOD-11-WRK-01) and the one-time codes of MOD-03 both use them.
// Nothing here writes a log line: a message body, a code and an address never reach the
// application log (MOD-11 rule 23) [TR §14].

/** One e-mail, already rendered. */
export interface EmailMessage {
  /** The recipient's address. One recipient per message. */
  to: string;
  subject: string;
  /** The plain-text part; always sent. */
  text: string;
  html?: string;
  /** Extra headers, such as `List-Unsubscribe` (MOD-11 rule 21). */
  headers?: Record<string, string>;
  /**
   * One send per key at the vendor: a retried job does not send the same mail twice
   * (MOD-11 rule 2). At most 256 characters.
   */
  idempotencyKey?: string;
}

/** One SMS, already rendered. */
export interface SmsMessage {
  /** The recipient's number in E.164 form (`+234…`). */
  to: string;
  body: string;
}

/** What the vendor answered for an accepted message. */
export interface SendResult {
  /** The vendor's name, stored in `notifications.provider`. */
  provider: string;
  /** The vendor's id for the message, stored in `notifications.provider_msg_id`. */
  providerMessageId: string;
}

export interface SendOptions {
  /** Ends the call early; each adapter also applies its own timeout. */
  signal?: AbortSignal;
}

export interface EmailSender {
  readonly provider: string;
  send(message: EmailMessage, options?: SendOptions): Promise<SendResult>;
}

export interface SmsSender {
  readonly provider: string;
  send(message: SmsMessage, options?: SendOptions): Promise<SendResult>;
}

/**
 * Why a send failed, by what the caller should do next (1MM-STD-16 section 6):
 *
 * - `rejected`: the vendor refused the message (a 4xx). Never retried.
 * - `rate_limited`: 429. Retried later, after `retryAfterSeconds` when the vendor gave one.
 * - `unavailable`: a timeout, a connection error or a 5xx. Retried with backoff.
 * - `not_configured`: this environment has no credentials for the vendor. Not retried.
 */
export type SendFailure = 'rejected' | 'rate_limited' | 'unavailable' | 'not_configured';

/**
 * A failed send. The message names the vendor, the failure and the HTTP status only: never the
 * recipient, the body, a credential or the vendor's own error text, which can quote any of them.
 */
export class SenderError extends Error {
  override readonly name = 'SenderError';
  readonly retryable: boolean;
  constructor(
    readonly provider: string,
    readonly failure: SendFailure,
    readonly details: {
      status?: number;
      retryAfterSeconds?: number;
      missing?: string[];
      /** The vendor's own numeric error code (Twilio's `code`), never its text. */
      vendorCode?: number;
    } = {},
  ) {
    super(
      failure === 'not_configured'
        ? `${provider} is not configured: set ${(details.missing ?? []).join(', ')}`
        : `${provider} send ${failure}${details.status ? ` (${details.status}${details.vendorCode === undefined ? '' : `, code ${details.vendorCode}`})` : ''}`,
    );
    this.retryable = failure === 'rate_limited' || failure === 'unavailable';
  }
}
