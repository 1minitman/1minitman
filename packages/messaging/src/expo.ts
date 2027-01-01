import { isRecord, sendTimeoutOf, type SendTimeout, postJson, trimTrailingSlashes } from './http';
import {
  SenderError,
  type PushMessage,
  type PushReceipt,
  type PushSender,
  type PushTicket,
  type PushTicketError,
} from './ports';

// `PushSender` on Expo's push service (MOD-11-API-02; TRX-175; GAP-MOD11-61). Expo's documented
// send call takes an array of messages and answers one ticket per message, in order. A ticket's
// error is the vendor's code, read by value only; its message text can quote the token.

export const EXPO_PROVIDER = 'expo';

/**
 * Expo's wire names for the iOS interruption levels (Expo push API `interruptionLevel`, after
 * `UNNotificationInterruptionLevel`); `critical` is never sent (1MM-STD-18 section 2.3).
 */
const EXPO_INTERRUPTION_LEVELS = {
  active: 'active',
  passive: 'passive',
  timeSensitive: 'time-sensitive',
} as const satisfies Record<NonNullable<PushMessage['interruptionLevel']>, string>;
export const EXPO_PUSH_URL = 'https://exp.host';
/** The most messages Expo takes in one send call; `send` refuses more. */
export const EXPO_BATCH_MAX = 100;

// Expo's receipt timing and batch, from the vendor's documentation only (GAP-MOD11-75,
// PLACEHOLDER until checked on staging): all three figures live here, and MOD-11-WRK-02c reads
// them from here.
/** The most ticket ids Expo takes in one receipts call; `receipts` refuses more. */
export const EXPO_RECEIPTS_MAX = 1000;
/** How long after a send Expo advises waiting before asking for its receipt (15 minutes). */
export const EXPO_RECEIPT_READY_AFTER_MS = 15 * 60_000;
/** How long Expo keeps a receipt (about a day); a ticket unanswered after this is expired. */
export const EXPO_RECEIPT_KEPT_MS = 24 * 60 * 60_000;

export interface ExpoConfig {
  /**
   * `EXPO_PUSH_ACCESS_TOKEN`, when the project turned on Expo's enhanced push security. Expo
   * accepts sends without it, so its absence never makes the sender unconfigured.
   */
  accessToken?: string;
  /** The timeout of one call, or a reader of `vendors.default.timeout_ms` (P-1005). */
  timeoutMs?: SendTimeout;
  /** A local stand-in's address in tests. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

const TICKET_ERRORS: Record<string, PushTicketError> = {
  DeviceNotRegistered: 'device_not_registered',
  MessageTooBig: 'message_too_big',
  MessageRateExceeded: 'message_rate_exceeded',
  InvalidCredentials: 'invalid_credentials',
};

/** One ticket from Expo's answer; anything unreadable means the call proved nothing. */
const ticketOf = (value: unknown): PushTicket => {
  if (isRecord(value) && value.status === 'ok' && typeof value.id === 'string' && value.id) {
    return { status: 'ok', id: value.id };
  }
  if (isRecord(value) && value.status === 'error') {
    const code = isRecord(value.details) ? value.details.error : undefined;
    return { status: 'error', error: (typeof code === 'string' && TICKET_ERRORS[code]) || 'other' };
  }
  throw new SenderError(EXPO_PROVIDER, 'unavailable', { status: 200 });
};

/** One receipt from Expo's answer; anything unreadable is left out, as if not ready. */
const receiptOf = (value: unknown): PushReceipt | undefined => {
  if (isRecord(value) && value.status === 'ok') return { status: 'ok' };
  if (isRecord(value) && value.status === 'error') {
    const code = isRecord(value.details) ? value.details.error : undefined;
    return { status: 'error', error: (typeof code === 'string' && TICKET_ERRORS[code]) || 'other' };
  }
  return undefined;
};

export const createExpoPushSender = (config: ExpoConfig = {}): PushSender => {
  const baseUrl = trimTrailingSlashes(config.baseUrl ?? EXPO_PUSH_URL);
  const headers = {
    accept: 'application/json',
    ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}),
  };
  return {
    provider: EXPO_PROVIDER,
    send: async (messages, options = {}) => {
      // One call, one batch: a later batch failing would lose the tickets of pushes already
      // sent, so batching is the caller's (WRK-02), which records each batch's answer.
      if (messages.length > EXPO_BATCH_MAX) {
        throw new Error(
          `an Expo send takes at most ${EXPO_BATCH_MAX} messages, got ${messages.length}`,
        );
      }
      if (messages.length === 0) return [];
      const answer = await postJson({
        provider: EXPO_PROVIDER,
        url: `${baseUrl}/--/api/v2/push/send`,
        headers,
        body: messages.map((message) => ({
          to: message.to,
          ...(message.title === undefined ? {} : { title: message.title }),
          ...(message.body === undefined ? {} : { body: message.body }),
          ...(message.data === undefined ? {} : { data: message.data }),
          ...(message.priority === undefined ? {} : { priority: message.priority }),
          ...(message.sound === undefined ? {} : { sound: message.sound }),
          ...(message.badge === undefined ? {} : { badge: message.badge }),
          ...(message.channelId === undefined ? {} : { channelId: message.channelId }),
          ...(message.interruptionLevel === undefined
            ? {}
            : { interruptionLevel: EXPO_INTERRUPTION_LEVELS[message.interruptionLevel] }),
          ...(message.contentAvailable ? { _contentAvailable: true } : {}),
        })),
        timeoutMs: await sendTimeoutOf(config.timeoutMs),
        signal: options.signal,
        fetch: config.fetch,
      });
      const data = isRecord(answer) ? answer.data : undefined;
      if (!Array.isArray(data) || data.length !== messages.length) {
        // Accepted, but not one ticket per message: nothing tells which were sent.
        throw new SenderError(EXPO_PROVIDER, 'unavailable', { status: 200 });
      }
      return data.map(ticketOf);
    },
    receipts: async (ids, options = {}) => {
      if (ids.length > EXPO_RECEIPTS_MAX) {
        throw new Error(
          `an Expo receipts call takes at most ${EXPO_RECEIPTS_MAX} ids, got ${ids.length}`,
        );
      }
      const found = new Map<string, PushReceipt>();
      if (ids.length === 0) return found;
      const answer = await postJson({
        provider: EXPO_PROVIDER,
        url: `${baseUrl}/--/api/v2/push/getReceipts`,
        headers,
        body: { ids },
        timeoutMs: await sendTimeoutOf(config.timeoutMs),
        signal: options.signal,
        fetch: config.fetch,
      });
      const data = isRecord(answer) ? answer.data : undefined;
      if (!isRecord(data)) throw new SenderError(EXPO_PROVIDER, 'unavailable', { status: 200 });
      // Only the ids asked for: an answer can never mark another ticket.
      for (const id of ids) {
        const receipt = Object.hasOwn(data, id) ? receiptOf(data[id]) : undefined;
        if (receipt) found.set(id, receipt);
      }
      return found;
    },
  };
};
