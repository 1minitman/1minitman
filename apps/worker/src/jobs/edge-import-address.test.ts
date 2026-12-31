import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { addressOf } from './edge-import';

// P-1355: the worker cannot import the API's platform code, so `addressOf` repeats its check.
// This keeps the two in step: on every input, both keep the same address or both give none.
const ROOT = join(import.meta.dir, '../../../..');

const INPUTS = [
  '198.51.100.7',
  '0.0.0.0',
  '2001:db8::1',
  '::ffff:192.0.2.1',
  '::1',
  'fe80::1%eth0',
  'fe80::1%25eth0',
  '999.1.1.1',
  '1.2.3',
  '01.2.3.4',
  '[2001:db8::1]',
  ' 198.51.100.7',
  '198.51.100.7, 10.0.0.1',
  '198.51.100.0/24',
  'unknown',
  '',
];

describe('edge-import addressOf and the API inetOrNull', () => {
  test('agree on every input', async () => {
    const { inetOrNull } = (await import(join(ROOT, 'apps/api/src/platform/inet.ts'))) as {
      inetOrNull: (value: string | null | undefined) => string | null;
    };
    for (const input of INPUTS) {
      expect({ input, worker: addressOf(input) }).toEqual({ input, worker: inetOrNull(input) });
    }
    expect(addressOf(undefined)).toBe(inetOrNull(undefined));
  });
});
