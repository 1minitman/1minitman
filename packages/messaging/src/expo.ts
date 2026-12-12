import { DEFAULT_SEND_TIMEOUT_MS, isRecord, postJson, trimTrailingSlashes } from './http';
import { SenderError, type PushSender, type PushTicket, type PushTicketError } from './ports';

// `PushSender` on Expo's push service (MOD-11-API-02; TRX-175; GAP-MOD11-61). Expo's documented
// send call takes an array of messages and answers one ticket per message, in order. A ticket's
// error is the vendor's code, read by value only; its message text can quote the token.

export const EXPO_PROVIDER = 'expo';
export const EXPO_PUSH_URL = 'https://exp.host';
/** The most messages Expo takes in one send call; `send` refuses more. */
export const EXPO_BATCH_MAX = 100;

export interface ExpoConfig {
  /**
   * `EXPO_PUSH_ACCESS_TOKEN`, when the project turned on Expo's enhanced push security. Expo
   * accepts sends without it, so its absence never makes the sender unconfigured.
   */
  accessToken?: string;
  timeoutMs?: number;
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

export const createExpoPushSender = (config: ExpoConfig = {}): PushSender => {
  const baseUrl = trimTrailingSlashes(config.baseUrl ?? EXPO_PUSH_URL);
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
        headers: {
          accept: 'application/json',
          ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}),
        },
        body: messages.map((message) => ({
          to: message.to,
          ...(message.title === undefined ? {} : { title: message.title }),
          ...(message.body === undefined ? {} : { body: message.body }),
          ...(message.data === undefined ? {} : { data: message.data }),
          ...(message.priority === undefined ? {} : { priority: message.priority }),
          ...(message.sound === undefined ? {} : { sound: message.sound }),
          ...(message.contentAvailable ? { _contentAvailable: true } : {}),
        })),
        timeoutMs: config.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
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
  };
};
