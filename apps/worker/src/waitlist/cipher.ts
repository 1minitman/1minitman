import { createFieldCipher, fieldKeySourceFromEnv, type FieldCipher } from '@1minitman/storage';
import { appEnvFromProcess } from '../config/env';

// The field cipher the waitlist work needs (MOD-15-API-08b, P-0645): to open a waitlist address
// for the approved export and the launch message, and to seal it again for the outbox. The same
// key settings as the delivery job's (FIELD_ENCRYPTION_KEY, or KMS in production); null without
// them, and the work that needs it then fails rather than sending or writing anything.

export const fieldCipherFromEnv = (env: Record<string, string | undefined>): FieldCipher | null => {
  const read = (name: string) => env[name]?.trim() ?? '';
  const source = fieldKeySourceFromEnv({
    APP_ENV: appEnvFromProcess(env),
    FIELD_ENCRYPTION_KEY: read('FIELD_ENCRYPTION_KEY'),
    AWS_REGION: read('AWS_REGION'),
    AWS_ACCESS_KEY_ID: read('AWS_ACCESS_KEY_ID'),
    AWS_SECRET_ACCESS_KEY: read('AWS_SECRET_ACCESS_KEY'),
    AWS_KMS_KEY_ID: read('AWS_KMS_KEY_ID'),
  });
  return source ? createFieldCipher(source) : null;
};

export const fieldCipherFromProcess = () => fieldCipherFromEnv(process.env);
