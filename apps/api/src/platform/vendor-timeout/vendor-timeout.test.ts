import { describe, expect, test } from 'bun:test';
import { VENDOR_TIMEOUTS } from '@1minitman/db';
import { vendorTimeoutReader } from './index';

// P-1005 (TRX-781): the API's vendor timeout reader.
describe('vendorTimeoutReader', () => {
  const pwned = 'vendors.pwned.timeout_ms' as const;

  test('a value in bounds is used, read again on every call', async () => {
    let value: unknown = 1500;
    const reader = vendorTimeoutReader(() => Promise.resolve(value))(pwned);
    expect(await reader()).toBe(1500);
    value = 2500;
    expect(await reader()).toBe(2500);
  });

  test('unset or out of bounds: the coded value', async () => {
    for (const value of [null, 10, 999_999, '1500']) {
      expect(await vendorTimeoutReader(() => Promise.resolve(value))(pwned)()).toBe(
        VENDOR_TIMEOUTS[pwned].fallback,
      );
    }
  });

  test('a config read that fails gives the coded value, never the failure', async () => {
    const reader = vendorTimeoutReader(() => Promise.reject(new Error('redis down')))(pwned);
    expect(await reader()).toBe(VENDOR_TIMEOUTS[pwned].fallback);
  });
});
