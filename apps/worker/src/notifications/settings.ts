import {
  createConsoleEmailSender,
  createConsoleSmsSender,
  createExpoPushSender,
  createResendEmailSender,
  createTermiiSmsSender,
  createTwilioSmsSender,
  RESEND_PROVIDER,
  TERMII_PROVIDER,
  TWILIO_PROVIDER,
  unconfiguredEmailSender,
  type SmsSender,
} from '@1minitman/messaging';
import { createFieldCipher, fieldKeySourceFromEnv } from '@1minitman/storage';
import { RedisClient } from 'bun';
import { SMS_SEND_TIMEOUT_MS, type DeliverySettings } from './deliver';
import { publishTimeoutMs } from '../platform/redis-timeouts';
import { createInboxSignal, type InboxRedis } from './inbox-signal';
import { appEnvFromProcess } from '../config/env';

// What `notifications.deliver` needs from the process, read when each run starts (as the export
// jobs do), so a worker without them still starts (MOD-11-WRK-01a, TRX-149):
// - the sender: Resend with RESEND_API_KEY and EMAIL_FROM; the console sink in `local` without
//   them; otherwise a sender that refuses, and the rows wait (decision (c));
// - the field cipher (FIELD_ENCRYPTION_KEY, or KMS in production), to open what the API sealed;
// - the link bases ADMIN_CONSOLE_ORIGIN and PUBLIC_SITE_URL (GAP-MOD11-14);
// - the SMS senders, one per vendor code (MOD-11-WRK-followup-twilio-sms-b, TRX-158). The vendor
//   of each send is `otpSmsVendor`'s (GAP-MOD02-33); a vendor with no sender here leaves the row
//   waiting (`sender_not_configured`):
//   - `termii`: Termii with TERMII_API_KEY, TERMII_SENDER_ID and TERMII_BASE_URL;
//   - `twilio` (GAP-MOD11-18): never on `local`, where a developer's file can hold credentials
//     that are not this project's. Elsewhere TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN, sent
//     through TWILIO_MESSAGING_SERVICE_SID, or outside production through TWILIO_FROM_NUMBER.
//     Production without the Messaging Service, or a malformed SID or number, leaves no sender;
//   - on `local`, the console sink stands in for each vendor without a sender;
// - the push sender (TRX-191): Expo, in every environment, since Expo takes sends without
//   EXPO_PUSH_ACCESS_TOKEN; the token is sent when it is set (enhanced push security);
// - REDIS_URL, for the inbox signal after the commit (GAP-MOD11-16). Without it the inbox row is
//   still written and the badge rebuilds on read. The job closes the client at the end of a run.

export type ProcessEnv = Record<string, string | undefined>;

const setting = (env: ProcessEnv, name: string) => env[name]?.trim() || undefined;

const missing = (named: Record<string, string | undefined>) =>
  Object.entries(named)
    .filter(([, value]) => !value)
    .map(([name]) => name);

/** Twilio when its settings make a usable sender (GAP-MOD11-18); otherwise null. */
const twilioSender = (
  env: ProcessEnv,
  production: boolean,
  timeoutMs: number,
): SmsSender | null => {
  const accountSid = setting(env, 'TWILIO_ACCOUNT_SID');
  const authToken = setting(env, 'TWILIO_AUTH_TOKEN');
  const service = setting(env, 'TWILIO_MESSAGING_SERVICE_SID');
  const number = production ? undefined : setting(env, 'TWILIO_FROM_NUMBER');
  if (!accountSid || !authToken || (!service && !number)) return null;
  try {
    return createTwilioSmsSender({
      accountSid,
      authToken,
      sender: service ? { messagingServiceSid: service } : { fromNumber: number ?? '' },
      timeoutMs,
    });
  } catch {
    // A malformed SID or number: the sender's own check. Nothing of the value is kept.
    return null;
  }
};

export const deliverySettingsFromEnv = (
  env: ProcessEnv,
  out: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  connect: (url: string) => InboxRedis = (url) => new RedisClient(url),
  // `vendors.default.timeout_ms`, read by the job when each run starts (P-1005, TRX-781).
  sendTimeoutMs: number = SMS_SEND_TIMEOUT_MS,
): DeliverySettings => {
  const appEnv = appEnvFromProcess(env);
  const apiKey = setting(env, 'RESEND_API_KEY');
  const from = setting(env, 'EMAIL_FROM');
  const sender =
    apiKey && from
      ? createResendEmailSender({ apiKey, from, timeoutMs: sendTimeoutMs })
      : appEnv === 'local'
        ? createConsoleEmailSender(out)
        : unconfiguredEmailSender(
            RESEND_PROVIDER,
            missing({ RESEND_API_KEY: apiKey, EMAIL_FROM: from }),
          );
  const source = fieldKeySourceFromEnv({
    APP_ENV: appEnv,
    FIELD_ENCRYPTION_KEY: setting(env, 'FIELD_ENCRYPTION_KEY') ?? '',
    AWS_REGION: setting(env, 'AWS_REGION') ?? '',
    AWS_ACCESS_KEY_ID: setting(env, 'AWS_ACCESS_KEY_ID') ?? '',
    AWS_SECRET_ACCESS_KEY: setting(env, 'AWS_SECRET_ACCESS_KEY') ?? '',
    AWS_KMS_KEY_ID: setting(env, 'AWS_KMS_KEY_ID') ?? '',
  });
  const termii = {
    TERMII_API_KEY: setting(env, 'TERMII_API_KEY'),
    TERMII_SENDER_ID: setting(env, 'TERMII_SENDER_ID'),
    TERMII_BASE_URL: setting(env, 'TERMII_BASE_URL'),
  };
  const smsSenders: Record<string, SmsSender> = {};
  if (missing(termii).length === 0) {
    smsSenders[TERMII_PROVIDER] = createTermiiSmsSender({
      apiKey: termii.TERMII_API_KEY ?? '',
      senderId: termii.TERMII_SENDER_ID ?? '',
      baseUrl: termii.TERMII_BASE_URL ?? '',
      timeoutMs: sendTimeoutMs,
    });
  }
  const twilio =
    appEnv === 'local' ? null : twilioSender(env, appEnv === 'production', sendTimeoutMs);
  if (twilio) smsSenders[TWILIO_PROVIDER] = twilio;
  if (appEnv === 'local') {
    for (const vendor of [TERMII_PROVIDER, TWILIO_PROVIDER]) {
      smsSenders[vendor] ??= createConsoleSmsSender(out);
    }
  }
  const accessToken = setting(env, 'EXPO_PUSH_ACCESS_TOKEN');
  const push = createExpoPushSender({
    timeoutMs: sendTimeoutMs,
    ...(accessToken ? { accessToken } : {}),
  });
  const redisUrl = setting(env, 'REDIS_URL');
  const consoleOrigin = setting(env, 'ADMIN_CONSOLE_ORIGIN');
  const siteUrl = setting(env, 'PUBLIC_SITE_URL');
  const apiUrl = setting(env, 'PUBLIC_API_URL');
  return {
    sender,
    smsSenders,
    push,
    sendTimeoutMs,
    // P-1006 (TRX-782): the publish timeout is the key last read by the runner.
    inbox: redisUrl ? createInboxSignal(connect(redisUrl), publishTimeoutMs) : null,
    cipher: source ? createFieldCipher(source) : null,
    ...(consoleOrigin ? { consoleOrigin } : {}),
    ...(siteUrl ? { siteUrl } : {}),
    ...(apiUrl ? { apiUrl } : {}),
  };
};

export const deliverySettingsFromProcess = (sendTimeoutMs?: number) =>
  deliverySettingsFromEnv(process.env, undefined, undefined, sendTimeoutMs);
