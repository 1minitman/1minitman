import {
  createConsoleEmailSender,
  createConsoleSmsSender,
  createResendEmailSender,
  createTermiiSmsSender,
  createTwilioSmsSender,
  RESEND_PROVIDER,
  TERMII_PROVIDER,
  TWILIO_PROVIDER,
  unconfiguredEmailSender,
  unconfiguredSmsSender,
  type ConsoleSinkWriter,
  type EmailSender,
  type SmsSender,
} from '@1minitman/messaging';
import { twilioStatusCallbackUrl } from './twilio-status-webhook';

/** The settings of the two senders, as `.env.example` names them. */
export interface SenderEnv {
  APP_ENV: string;
  RESEND_API_KEY: string;
  EMAIL_FROM: string;
  TERMII_API_KEY: string;
  TERMII_SENDER_ID: string;
  TERMII_BASE_URL: string;
  /** Twilio Programmable Messaging (GAP-MOD11-18): the account and its auth token. */
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  /** The Messaging Service (`MG…`): preferred, and the only sender production accepts. */
  TWILIO_MESSAGING_SERVICE_SID: string;
  /** A plain number for Twilio's default or trial sender; never in production. */
  TWILIO_FROM_NUMBER: string;
  /** The API's public origin: with it, each Twilio send asks for a status callback (P-1490). */
  PUBLIC_API_URL?: string;
}

/**
 * P-1490 (GAP-MOD18-12): the `StatusCallback` a Twilio send asks for, the API's
 * `/webhooks/twilio-status`; none without a public URL.
 */
export const twilioStatusCallbackOf = (env: Pick<SenderEnv, 'PUBLIC_API_URL'>) =>
  env.PUBLIC_API_URL && URL.canParse(env.PUBLIC_API_URL)
    ? { statusCallbackUrl: twilioStatusCallbackUrl(env.PUBLIC_API_URL) }
    : {};

const missing = (settings: Record<string, string>) =>
  Object.entries(settings)
    .filter(([, value]) => value.length === 0)
    .map(([name]) => name);

/**
 * The real senders when their settings are present. Without them: on `local` the console sink
 * (`.env.example`: codes are printed instead of sent); anywhere else a sender that fails every
 * send and names what is missing, so a hosted environment never drops a message in silence
 * (1MM-STD-16 section 8).
 */
export const sendersFromEnv = (
  env: SenderEnv,
  consoleOut: ConsoleSinkWriter,
  /** Reads `vendors.default.timeout_ms` on every send (P-1005); the senders' 10 s when absent. */
  timeoutMs?: () => Promise<number>,
): { email: EmailSender; sms: SmsSender } => {
  const timeout = timeoutMs ? { timeoutMs } : {};
  const local = env.APP_ENV === 'local';

  const emailMissing = missing({ RESEND_API_KEY: env.RESEND_API_KEY, EMAIL_FROM: env.EMAIL_FROM });
  const email =
    emailMissing.length === 0
      ? createResendEmailSender({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, ...timeout })
      : local
        ? createConsoleEmailSender(consoleOut)
        : unconfiguredEmailSender(RESEND_PROVIDER, emailMissing);

  return { email, sms: smsSenderFromEnv(env, consoleOut, timeout) };
};

/**
 * Raised at start-up when production would send SMS through Twilio without its Messaging
 * Service: the registered "minitman" sender lives there, and a plain number is not accepted
 * (GAP-MOD11-18). Names settings, never values.
 */
export class SmsSenderConfigError extends Error {
  override readonly name = 'SmsSenderConfigError';
}

/**
 * The SMS sender (GAP-MOD11-18):
 *
 * - Termii when its three settings are set;
 * - otherwise, except on `local`, Twilio when its account settings are present: through
 *   `TWILIO_MESSAGING_SERVICE_SID` when set, else, outside production, through
 *   `TWILIO_FROM_NUMBER` (Twilio's default or trial sender). Production with Twilio selected and
 *   no Messaging Service refuses to start (`SmsSenderConfigError`); a malformed SID or number
 *   refuses too, from the sender's own check;
 * - otherwise the console sink on `local`, and elsewhere a sender that names Termii's missing
 *   settings.
 *
 * One-time codes are sent by the worker's `notifications.deliver`, which chooses between the two per
 * send (`otpSmsVendor`, GAP-MOD02-33) and sends each at most once (TRX-158).
 */
const smsSenderFromEnv = (
  env: SenderEnv,
  consoleOut: ConsoleSinkWriter,
  timeout: { timeoutMs?: () => Promise<number> },
): SmsSender => {
  const local = env.APP_ENV === 'local';
  const termiiMissing = missing({
    TERMII_API_KEY: env.TERMII_API_KEY,
    TERMII_SENDER_ID: env.TERMII_SENDER_ID,
    TERMII_BASE_URL: env.TERMII_BASE_URL,
  });
  if (termiiMissing.length === 0) {
    return createTermiiSmsSender({
      apiKey: env.TERMII_API_KEY,
      senderId: env.TERMII_SENDER_ID,
      baseUrl: env.TERMII_BASE_URL,
      ...timeout,
    });
  }
  // Never on `local`: a developer's file can hold Twilio credentials that are not this
  // project's, and local codes are printed, not sent (`.env.example`).
  const twilioSelected =
    !local && (env.TWILIO_ACCOUNT_SID.length > 0 || env.TWILIO_AUTH_TOKEN.length > 0);
  if (twilioSelected) {
    const production = env.APP_ENV === 'production';
    if (production && env.TWILIO_MESSAGING_SERVICE_SID.length === 0) {
      throw new SmsSenderConfigError(
        'production sends SMS through Twilio only with TWILIO_MESSAGING_SERVICE_SID set; TWILIO_FROM_NUMBER is not accepted there',
      );
    }
    const twilioMissing = missing({
      TWILIO_ACCOUNT_SID: env.TWILIO_ACCOUNT_SID,
      TWILIO_AUTH_TOKEN: env.TWILIO_AUTH_TOKEN,
    });
    const service = env.TWILIO_MESSAGING_SERVICE_SID;
    const number = production ? '' : env.TWILIO_FROM_NUMBER;
    if (service.length === 0 && number.length === 0) {
      twilioMissing.push('TWILIO_MESSAGING_SERVICE_SID');
    }
    if (twilioMissing.length === 0) {
      return createTwilioSmsSender({
        accountSid: env.TWILIO_ACCOUNT_SID,
        authToken: env.TWILIO_AUTH_TOKEN,
        sender: service.length > 0 ? { messagingServiceSid: service } : { fromNumber: number },
        ...twilioStatusCallbackOf(env),
        ...timeout,
      });
    }
    return unconfiguredSmsSender(TWILIO_PROVIDER, twilioMissing);
  }
  return local
    ? createConsoleSmsSender(consoleOut)
    : unconfiguredSmsSender(TERMII_PROVIDER, termiiMissing);
};
