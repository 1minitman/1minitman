import { isRecord, sendTimeoutOf, type SendTimeout, postForm, trimTrailingSlashes } from './http';
import { SenderError, type SmsSender } from './ports';

// `SmsSender` on Twilio Programmable Messaging (MOD-11-WRK-followup-twilio-sms-a, GAP-MOD11-18,
// TRX-156). It carries our own text, one-time codes included: Twilio Verify is not used, since
// codes are hashed, locked and failed over by the product (GAP-MOD03-34).

export const TWILIO_PROVIDER = 'twilio';
export const TWILIO_API_URL = 'https://api.twilio.com';

/**
 * Who the message is from. A Messaging Service (`MG…`) is preferred and is the only choice in
 * production, where the registered "minitman" sender lives on it. A plain number (`From`) is for
 * environments that send through Twilio's default or trial sender (GAP-MOD11-18).
 */
export type TwilioSender = { messagingServiceSid: string } | { fromNumber: string };

export interface TwilioConfig {
  /** `TWILIO_ACCOUNT_SID` (`AC…`): the account the message is sent from, and the basic-auth user. */
  accountSid: string;
  /** `TWILIO_AUTH_TOKEN`: the basic-auth password. Never logged. */
  authToken: string;
  sender: TwilioSender;
  /**
   * `StatusCallback` (P-1490, GAP-MOD18-12): the API's `/webhooks/twilio-status`, where Twilio
   * reports whether each message was delivered. Absent: no callback is asked for.
   */
  statusCallbackUrl?: string;
  /** Tests only: where the REST API is. */
  baseUrl?: string;
  /** The timeout of one call, or a reader of `vendors.default.timeout_ms` (P-1005). */
  timeoutMs?: SendTimeout;
  fetch?: typeof fetch;
}

const E164 = /^\+[1-9]\d{6,14}$/;
const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
const SERVICE_SID = /^MG[0-9a-f]{32}$/;

/**
 * Twilio error codes the product meets, all answered with a 4xx and so `rejected` (permanent,
 * never retried): 21211 an invalid `To` number; 21608 a trial account sending to a number it has
 * not verified; 21610 the recipient replied STOP; 21614 `To` is not a mobile number; 20003 the
 * credentials were refused. A 429 (Twilio's 20429) is `rate_limited` and a 5xx `unavailable`,
 * both retried. The code travels on `SenderError.details.vendorCode`, never Twilio's text.
 */
export const TWILIO_PERMANENT_CODES = [20003, 21211, 21608, 21610, 21614] as const;

/** Refuses a configuration that could never send, naming the setting and never its value. */
const checkConfig = (config: TwilioConfig) => {
  if (!ACCOUNT_SID.test(config.accountSid)) {
    throw new Error('TWILIO_ACCOUNT_SID must be an account SID (AC followed by 32 hex digits)');
  }
  if (config.authToken.length === 0) throw new Error('TWILIO_AUTH_TOKEN is empty');
  if ('messagingServiceSid' in config.sender) {
    if (!SERVICE_SID.test(config.sender.messagingServiceSid)) {
      throw new Error(
        'TWILIO_MESSAGING_SERVICE_SID must be a Messaging Service SID (MG followed by 32 hex digits)',
      );
    }
  } else if (!E164.test(config.sender.fromNumber)) {
    throw new Error('TWILIO_FROM_NUMBER must be in E.164 form');
  }
  if (config.statusCallbackUrl !== undefined) {
    const protocol = URL.canParse(config.statusCallbackUrl)
      ? new URL(config.statusCallbackUrl).protocol
      : '';
    if (protocol !== 'https:' && protocol !== 'http:') {
      throw new Error('the Twilio status callback must be an http(s) URL');
    }
  }
};

/** `SmsSender` on Twilio's `POST /2010-04-01/Accounts/{AccountSid}/Messages.json`. */
export const createTwilioSmsSender = (config: TwilioConfig): SmsSender => {
  checkConfig(config);
  const url = `${trimTrailingSlashes(config.baseUrl ?? TWILIO_API_URL)}/2010-04-01/Accounts/${config.accountSid}/Messages.json`;
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`;
  const from: Record<string, string> =
    'messagingServiceSid' in config.sender
      ? { MessagingServiceSid: config.sender.messagingServiceSid }
      : { From: config.sender.fromNumber };
  const callback: Record<string, string> =
    config.statusCallbackUrl === undefined ? {} : { StatusCallback: config.statusCallbackUrl };
  return {
    provider: TWILIO_PROVIDER,
    send: async (message, options = {}) => {
      if (!E164.test(message.to)) throw new Error('an SMS recipient must be in E.164 form');
      const answer = await postForm({
        provider: TWILIO_PROVIDER,
        url,
        headers: { authorization },
        body: { To: message.to, Body: message.body, ...from, ...callback },
        timeoutMs: await sendTimeoutOf(config.timeoutMs),
        signal: options.signal,
        fetch: config.fetch,
      });
      const sid = isRecord(answer) ? answer.sid : undefined;
      if (typeof sid !== 'string' || sid.length === 0) {
        // Accepted or not is unknown without the message's SID: retry rather than assume.
        throw new SenderError(TWILIO_PROVIDER, 'unavailable');
      }
      return { provider: TWILIO_PROVIDER, providerMessageId: sid };
    },
  };
};
