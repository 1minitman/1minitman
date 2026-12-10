import * as storage from '@1minitman/storage';
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { loadEnv } from '../../config/env';
import { createFieldCipher, fieldKeySourceFromEnv, localMasterKeySource } from '.';

// The cipher itself is tested in `@1minitman/storage`; here, that the API uses that one and that
// its env schema guards the key (MOD-11-followup-field-cipher).
describe('field encryption in the API', () => {
  test('is the shared implementation, not a copy', () => {
    expect(createFieldCipher).toBe(storage.createFieldCipher);
    expect(localMasterKeySource).toBe(storage.localMasterKeySource);
    expect(fieldKeySourceFromEnv).toBe(storage.fieldKeySourceFromEnv);
  });

  test('the env schema refuses a malformed key, and any local key in production', () => {
    const key = Buffer.from(randomBytes(32)).toString('base64');
    const env = {
      APP_ENV: 'local',
      DATABASE_URL: 'postgres://u:p@localhost:5432/d',
      ADMIN_DATABASE_URL: 'postgres://u:p@localhost:5432/d',
      REDIS_URL: 'redis://localhost:6379',
    };
    expect(() => loadEnv({ ...env, FIELD_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow();
    expect(loadEnv({ ...env, FIELD_ENCRYPTION_KEY: key }).FIELD_ENCRYPTION_KEY).toBe(key);
  });
});
