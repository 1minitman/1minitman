import { describe, expect, test } from 'bun:test';
import { WAITLIST_IDENTIFIER_COLUMN } from '@1minitman/db';
import { fieldCipherFromEnv, fieldCipherFromProcess } from './cipher';

// MOD-15-API-08b (P-0645): the waitlist work's field cipher, from the same key settings as the
// delivery job's. A synthetic key per run: no real key is read.

const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
const ROW = '0190a5a0-0000-7000-8000-000000000645';
const ADDRESS = new TextEncoder().encode('waitlist.cipher@example.test');

describe('the waitlist field cipher (P-0645)', () => {
  test('a local key opens what it sealed, for the same column and row only', async () => {
    const cipher = fieldCipherFromEnv({ APP_ENV: 'local', FIELD_ENCRYPTION_KEY: ` ${key()} ` });
    expect(cipher).not.toBeNull();
    const sealed = await cipher!.encrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, ADDRESS);
    expect(Buffer.from(sealed).includes(Buffer.from(ADDRESS))).toBe(false);
    expect(await cipher!.decrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, sealed)).toEqual(ADDRESS);
    const otherRow = '0190a5a0-0000-7000-8000-000000000646';
    await expect(cipher!.decrypt(WAITLIST_IDENTIFIER_COLUMN, otherRow, sealed)).rejects.toThrow();
  });

  test('another key, or a changed or malformed value, does not open', async () => {
    const cipher = fieldCipherFromEnv({ APP_ENV: 'local', FIELD_ENCRYPTION_KEY: key() })!;
    const other = fieldCipherFromEnv({ APP_ENV: 'local', FIELD_ENCRYPTION_KEY: key() })!;
    const sealed = await cipher.encrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, ADDRESS);
    await expect(other.decrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, sealed)).rejects.toThrow();
    const changed = new Uint8Array(sealed);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    await expect(cipher.decrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, changed)).rejects.toThrow();
    await expect(
      cipher.decrypt(WAITLIST_IDENTIFIER_COLUMN, ROW, new Uint8Array([1, 2, 3])),
    ).rejects.toThrow();
  });

  test('without a key or KMS settings there is no cipher, and production refuses a local key', () => {
    // P-1132: no APP_ENV is refused, never read as local.
    expect(() => fieldCipherFromEnv({})).toThrow(/APP_ENV/);
    expect(fieldCipherFromEnv({ APP_ENV: 'local' })).toBeNull();
    expect(fieldCipherFromEnv({ APP_ENV: 'local', FIELD_ENCRYPTION_KEY: '   ' })).toBeNull();
    expect(fieldCipherFromEnv({ APP_ENV: 'production' })).toBeNull();
    expect(() =>
      fieldCipherFromEnv({ APP_ENV: 'production', FIELD_ENCRYPTION_KEY: key() }),
    ).toThrow();
  });

  test('the process settings are read the same way', () => {
    const fromProcess = fieldCipherFromProcess();
    const expected = fieldCipherFromEnv(process.env);
    expect(fromProcess === null).toBe(expected === null);
  });
});
