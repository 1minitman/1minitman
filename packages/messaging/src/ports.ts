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
 * One push notification, already rendered (MOD-11-API-02, TRX-175). `to` is an Expo push token;
 * `data` reaches the app with the notification (the deep link, the notification's id).
 */
export interface PushMessage {
  to: string;
  title?: string;
  body?: string;
  /**
   * A JSON object the app receives with the push (1MM-STD-18 section 5.2: the worker builds it
   * to `PushDataSchema` in `@1minitman/contracts`). Expo delivers it as an object on both
   * platforms.
   */
  data?: Readonly<Record<string, PushDataValue>>;
  /** `high` wakes the device at once; Expo's default otherwise. */
  priority?: 'default' | 'normal' | 'high';
  /** iOS background delivery with no alert or sound (`_contentAvailable`). */
  contentAvailable?: boolean;
  /**
   * `default` plays the device's notification sound; left out, the push arrives without one
   * (MOD-11 rule 7: a push in quiet hours is delivered silently).
   */
  sound?: 'default';
  /**
   * The app-icon badge the phone shows (iOS; Expo leaves Android alone): the member's
   * `chats + activity` total when the push is sent (TRX-017, GAP-STD18-03).
   */
  badge?: number;
  /**
   * Android only: the notification channel (a `notification_categories.key`). A channel the
   * device has not created hides the push, so it is set only for an app that creates them.
   */
  channelId?: string;
  /**
   * iOS only (1MM-STD-18 section 2.3): `timeSensitive` may break through Focus, `passive` arrives
   * without sound or wake.
   */
  interruptionLevel?: 'active' | 'passive' | 'timeSensitive';
}

/** A JSON value inside `PushMessage.data`. */
export type PushDataValue =
  | string
  | number
  | boolean
  | null
  | readonly PushDataValue[]
  | { readonly [key: string]: PushDataValue };

/**
 * Why the vendor refused one push of a batch (Expo's ticket `details.error`). Rule 12:
 * `device_not_registered` invalidates the token and is never retried.
 */
export type PushTicketError =
  | 'device_not_registered'
  | 'message_too_big'
  | 'message_rate_exceeded'
  | 'invalid_credentials'
  | 'other';

/** The vendor's answer for one push, in the order the messages were given. */
export type PushTicket = { status: 'ok'; id: string } | { status: 'error'; error: PushTicketError };

/**
 * The vendor's later word on one ticket (Expo's push receipt): delivered to the platform's push
 * service, or refused there. `device_not_registered` invalidates the token (rule 12).
 */
export type PushReceipt = { status: 'ok' } | { status: 'error'; error: PushTicketError };

export interface PushSender {
  readonly provider: string;
  /**
   * One vendor call: at most the vendor's batch size (Expo: 100), refused above it. One ticket
   * per message, in order. A whole-call failure throws a `SenderError`.
   */
  send(messages: readonly PushMessage[], options?: SendOptions): Promise<PushTicket[]>;
  /**
   * The receipts of earlier tickets (MOD-11-WRK-02c, TRX-193): one vendor call of at most the
   * vendor's receipt batch (Expo: 1000 ids), refused above it. A ticket whose receipt is not ready
   * yet is absent from the answer. A whole-call failure throws a `SenderError`. Absent on a
   * sender without receipts.
   */
  receipts?(ids: readonly string[], options?: SendOptions): Promise<Map<string, PushReceipt>>;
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
