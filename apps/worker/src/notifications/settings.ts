import {
  createConsoleEmailSender,
  createResendEmailSender,
  RESEND_PROVIDER,
  unconfiguredEmailSender,
} from '@1minitman/messaging';
import { createFieldCipher, fieldKeySourceFromEnv } from '@1minitman/storage';
import type { DeliveryDeps } from './deliver';

// What `notifications.deliver` needs from the process, read when each run starts (as the export
// jobs do), so a worker without them still starts (MOD-11-WRK-01a, TRX-149):
// - the sender: Resend with RESEND_API_KEY and EMAIL_FROM; the console sink in `local` without
//   them; otherwise a sender that refuses, and the rows wait (decision (c));
// - the field cipher (FIELD_ENCRYPTION_KEY, or KMS in production), to open what the API sealed;
// - the link bases ADMIN_CONSOLE_ORIGIN and PUBLIC_SITE_URL (GAP-MOD11-14).

export type ProcessEnv = Record<string, string | undefined>;

const setting = (env: ProcessEnv, name: string) => env[name]?.trim() || undefined;

export const deliverySettingsFromEnv = (
  env: ProcessEnv,
  out: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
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
            [apiKey ? '' : 'RESEND_API_KEY', from ? '' : 'EMAIL_FROM'].filter(Boolean),
          );
  const source = fieldKeySourceFromEnv({
    APP_ENV: appEnv,
    FIELD_ENCRYPTION_KEY: setting(env, 'FIELD_ENCRYPTION_KEY') ?? '',
    AWS_REGION: setting(env, 'AWS_REGION') ?? '',
    AWS_ACCESS_KEY_ID: setting(env, 'AWS_ACCESS_KEY_ID') ?? '',
    AWS_SECRET_ACCESS_KEY: setting(env, 'AWS_SECRET_ACCESS_KEY') ?? '',
    AWS_KMS_KEY_ID: setting(env, 'AWS_KMS_KEY_ID') ?? '',
  });
  const consoleOrigin = setting(env, 'ADMIN_CONSOLE_ORIGIN');
  const siteUrl = setting(env, 'PUBLIC_SITE_URL');
  return {
    sender,
    cipher: source ? createFieldCipher(source) : null,
    ...(consoleOrigin ? { consoleOrigin } : {}),
    ...(siteUrl ? { siteUrl } : {}),
  };
};

export const deliverySettingsFromProcess = () => deliverySettingsFromEnv(process.env);
