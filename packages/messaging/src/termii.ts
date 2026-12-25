import { isRecord, sendTimeoutOf, type SendTimeout, postJson, trimTrailingSlashes } from './http';
import { SenderError, type SmsSender } from './ports';

export const TERMII_PROVIDER = 'termii';

/** Termii's routes: `generic` for ordinary traffic, `dnd` for numbers on Do-Not-Disturb. */
export type TermiiChannel = 'generic' | 'dnd';

export interface TermiiConfig {
  /** `TERMII_API_KEY`. Termii takes it in the request body, so the body is never logged. */
  apiKey: string;
  /** `TERMII_SENDER_ID`: the sender name registered and approved at Termii. */
  senderId: string;
  /** `TERMII_BASE_URL`: the account's own base URL, shown on the Termii dashboard. */
  baseUrl: string;
  channel?: TermiiChannel;
  /** The timeout of one call, or a reader of `vendors.default.timeout_ms` (P-1005). */
  timeoutMs?: SendTimeout;
  fetch?: typeof fetch;
}

const E164 = /^\+[1-9]\d{6,14}$/;

/** `SmsSender` on Termii's `POST /api/sms/send` [OD-06]. */
export const createTermiiSmsSender = (config: TermiiConfig): SmsSender => {
  const baseUrl = trimTrailingSlashes(config.baseUrl);
  return {
    provider: TERMII_PROVIDER,
    send: async (message, options = {}) => {
      if (!E164.test(message.to)) throw new Error('an SMS recipient must be in E.164 form');
      const answer = await postJson({
        provider: TERMII_PROVIDER,
        url: `${baseUrl}/api/sms/send`,
        headers: {},
        body: {
          api_key: config.apiKey,
          // Termii takes the number in international form without the plus sign.
          to: message.to.slice(1),
          from: config.senderId,
          sms: message.body,
          type: 'plain',
          channel: config.channel ?? 'generic',
        },
        timeoutMs: await sendTimeoutOf(config.timeoutMs),
        signal: options.signal,
        fetch: config.fetch,
      });
      const id = isRecord(answer) ? answer.message_id : undefined;
      if (typeof id !== 'string' || id.length === 0) {
        throw new SenderError(TERMII_PROVIDER, 'unavailable', { status: 200 });
      }
      return { provider: TERMII_PROVIDER, providerMessageId: id };
    },
  };
};
