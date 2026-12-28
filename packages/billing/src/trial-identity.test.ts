import { describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { TRIAL_IDENTITY_CONTEXT, trialIdentityKey } from './trial-identity';

const fingerprint = (n: number) => {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(28, n);
  return bytes;
};
const hex = (b: Buffer | null) => b?.toString('hex') ?? null;

describe('trialIdentityKey (P-0513, TRX-300 keyed)', () => {
  test('keyed: HMAC-SHA256 of the context and fingerprint; the same fingerprint gives the same key', () => {
    const settings = { secret: 'test-trial-key-one', appEnv: 'production' };
    const expected = createHmac('sha256', 'test-trial-key-one')
      .update(Buffer.concat([Buffer.from(TRIAL_IDENTITY_CONTEXT), fingerprint(7)]))
      .digest('hex');
    expect({
      first: hex(trialIdentityKey(fingerprint(7), settings)),
      again: hex(trialIdentityKey(fingerprint(7), settings)),
      length: trialIdentityKey(fingerprint(7), settings)!.length,
    }).toEqual({ first: expected, again: expected, length: 32 });
  });

  test('another secret or another fingerprint gives another key', () => {
    const one = hex(
      trialIdentityKey(fingerprint(7), { secret: 'test-trial-key-one', appEnv: 'staging' }),
    );
    expect([
      hex(trialIdentityKey(fingerprint(7), { secret: 'test-trial-key-two', appEnv: 'staging' })) ===
        one,
      hex(trialIdentityKey(fingerprint(8), { secret: 'test-trial-key-one', appEnv: 'staging' })) ===
        one,
    ]).toEqual([false, false]);
  });

  test('no secret outside local: no key; on local the unkeyed fallback (GAP-MOD10-96, P-1162); no fingerprint: no key', () => {
    const unkeyed = createHash('sha256')
      .update(Buffer.concat([Buffer.from(TRIAL_IDENTITY_CONTEXT), fingerprint(7)]))
      .digest('hex');
    expect({
      production: trialIdentityKey(fingerprint(7), { secret: ' ', appEnv: 'production' }),
      staging: trialIdentityKey(fingerprint(7), { secret: '', appEnv: 'staging' }),
      dev: trialIdentityKey(fingerprint(7), { secret: ' ', appEnv: 'dev' }),
      local: hex(trialIdentityKey(fingerprint(7), { secret: '', appEnv: 'local' })),
      none: trialIdentityKey(null, { secret: 'test-trial-key-one', appEnv: 'staging' }),
      empty: trialIdentityKey(new Uint8Array(0), {
        secret: 'test-trial-key-one',
        appEnv: 'staging',
      }),
    }).toEqual({
      production: null,
      staging: null,
      dev: null,
      local: unkeyed,
      none: null,
      empty: null,
    });
  });
});
