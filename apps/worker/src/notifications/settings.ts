import {
  createConsoleEmailSender,
  createConsoleSmsSender,
  createResendEmailSender,
  createTermiiSmsSender,
  RESEND_PROVIDER,
  TERMII_PROVIDER,
  unconfiguredEmailSender,
  unconfiguredSmsSender,
} from '@1minitman/messaging';
import { createFieldCipher, fieldKeySourceFromEnv } from '@1minitman/storage';
import { RedisClient } from 'bun';
import type { DeliveryDeps } from './deliver';
import { createInboxSignal, type InboxRedis } from './inbox-signal';

// What `notifications.deliver` needs from the process, read when each run starts (as the export
// jobs do), so a worker without them still starts (MOD-11-WRK-01a, TRX-149):
// - the sender: Resend with RESEND_API_KEY and EMAIL_FROM; the console sink in `local` without
//   them; otherwise a sender that refuses, and the rows wait (decision (c));
// - the field cipher (FIELD_ENCRYPTION_KEY, or KMS in production), to open what the API sealed;
// - the link bases ADMIN_CONSOLE_ORIGIN and PUBLIC_SITE_URL (GAP-MOD11-14);
// - the SMS sender (MOD-11-WRK-01b, TRX-151): Termii with TERMII_API_KEY, TERMII_SENDER_ID and
//   TERMII_BASE_URL, the console sink in `local`, otherwise one that refuses, and the rows wait;
// - REDIS_URL, for the inbox signal after the commit (GAP-MOD11-16). Without it the inbox row is
//   still written and the badge rebuilds on read. The job closes the client at the end of a run.

export type ProcessEnv = Record<string, string | undefined>;

const setting = (env: ProcessEnv, name: string) => env[name]?.trim() || undefined;

const missing = (named: Record<string, string | undefined>) =>
  Object.entries(named)
    .filter(([, value]) => !value)
    .map(([name]) => name);

export const deliverySettingsFromEnv = (
  env: ProcessEnv,
  out: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  connect: (url: string) => InboxRedis = (url) => new RedisClient(url),
): DeliveryDeps => {
  const appEnv = setting(env, 'APP_ENV') ?? 'local';
  const apiKey = setting(env, 'RESEND_API_KEY');
  const from = setting(env, 'EMAIL_FROM');
  const sender =
    apiKey && from
      ? createResendEmailSender({ apiKey, from })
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
  const termiiMissing = missing(termii);
  const sms =
    termiiMissing.length === 0
      ? createTermiiSmsSender({
          apiKey: termii.TERMII_API_KEY ?? '',
          senderId: termii.TERMII_SENDER_ID ?? '',
          baseUrl: termii.TERMII_BASE_URL ?? '',
        })
      : appEnv === 'local'
        ? createConsoleSmsSender(out)
        : unconfiguredSmsSender(TERMII_PROVIDER, termiiMissing);
  const redisUrl = setting(env, 'REDIS_URL');
  const consoleOrigin = setting(env, 'ADMIN_CONSOLE_ORIGIN');
  const siteUrl = setting(env, 'PUBLIC_SITE_URL');
  return {
    sender,
    sms,
    inbox: redisUrl ? createInboxSignal(connect(redisUrl)) : null,
    cipher: source ? createFieldCipher(source) : null,
    ...(consoleOrigin ? { consoleOrigin } : {}),
    ...(siteUrl ? { siteUrl } : {}),
  };
};

export const deliverySettingsFromProcess = () => deliverySettingsFromEnv(process.env);
