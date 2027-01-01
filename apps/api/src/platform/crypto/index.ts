import { vendorIdleMs } from '@1minitman/db';

// Field encryption lives in `@1minitman/storage` (MOD-11-followup-field-cipher, GAP-MOD11-13), so
// the worker opens what the API seals; the API keeps importing it from here.
export {
  createFieldCipher,
  DATA_KEY_TTL_MS,
  FIELD_CIPHER_VERSION,
  FIELD_ENCRYPTION_CONTEXT,
  FieldEncryptionError,
  FieldEncryptionUnavailableError,
  fieldKeySourceFromEnv,
  kmsFieldKeySource,
  localMasterKeySource,
} from '@1minitman/storage';
export type {
  FieldCipher,
  FieldEncryptionEnv,
  FieldKeyMode,
  FieldKeySource,
} from '@1minitman/storage';

/**
 * P-1397 (TRX-1172): the idle allowance (`allowIdle`) for a raw transaction that encrypts fields
 * inside it. An encrypt calls KMS only when the cipher's data key is older than `DATA_KEY_TTL_MS`,
 * and the calls after it reuse the new key, so at most one KMS call falls in any wait; it is
 * bounded by `vendors.aws.timeout_ms`, and the margin covers the Redis read of that key.
 */
export const FIELD_CIPHER_IDLE_MS = vendorIdleMs('vendors.aws.timeout_ms', 1);
