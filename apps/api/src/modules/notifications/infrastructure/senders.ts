import {
  createConsoleEmailSender,
  createConsoleSmsSender,
  createResendEmailSender,
  createTermiiSmsSender,
  RESEND_PROVIDER,
  TERMII_PROVIDER,
  unconfiguredEmailSender,
  unconfiguredSmsSender,
  type ConsoleSinkWriter,
  type EmailSender,
  type SmsSender,
} from '@1minitman/messaging';

/** The settings of the two senders, as `.env.example` names them. */
export interface SenderEnv {
  APP_ENV: string;
  RESEND_API_KEY: string;
  EMAIL_FROM: string;
  TERMII_API_KEY: string;
  TERMII_SENDER_ID: string;
  TERMII_BASE_URL: string;
}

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
): { email: EmailSender; sms: SmsSender } => {
  const local = env.APP_ENV === 'local';

  const emailMissing = missing({ RESEND_API_KEY: env.RESEND_API_KEY, EMAIL_FROM: env.EMAIL_FROM });
  const email =
    emailMissing.length === 0
      ? createResendEmailSender({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM })
      : local
        ? createConsoleEmailSender(consoleOut)
        : unconfiguredEmailSender(RESEND_PROVIDER, emailMissing);

  const smsMissing = missing({
    TERMII_API_KEY: env.TERMII_API_KEY,
    TERMII_SENDER_ID: env.TERMII_SENDER_ID,
    TERMII_BASE_URL: env.TERMII_BASE_URL,
  });
  const sms =
    smsMissing.length === 0
      ? createTermiiSmsSender({
          apiKey: env.TERMII_API_KEY,
          senderId: env.TERMII_SENDER_ID,
          baseUrl: env.TERMII_BASE_URL,
        })
      : local
        ? createConsoleSmsSender(consoleOut)
        : unconfiguredSmsSender(TERMII_PROVIDER, smsMissing);

  return { email, sms };
};
