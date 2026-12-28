import { describe, expect, test } from 'bun:test';
import { trialIdentityKey } from '@1minitman/billing';
import {
  billingSyncSignal,
  chargebacksFromProcess,
  flutterwaveFromProcess,
  refundsFromProcess,
  trialIdentityFromProcess,
} from './billing-sync';

// MOD-10-API-04a (P-0512; TRX-302): Flutterwave from the process settings. The keys below are
// test values set and restored here; no real key is read and no request leaves the process.

const withEnv = <T>(values: Record<string, string | undefined>, run: () => T): T => {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const put = (entries: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  put(values);
  try {
    return run();
  } finally {
    put(saved);
  }
};

describe('flutterwaveFromProcess', () => {
  test('no key: no client, so Flutterwave events wait', () => {
    for (const key of [undefined, '', '   ']) {
      expect(
        withEnv({ FLUTTERWAVE_SECRET_KEY: key, APP_ENV: 'staging' }, flutterwaveFromProcess),
      ).toEqual({ flutterwave: null, subscriptionControl: null, deployment: 'sandbox' });
    }
  });

  test('production accepts live payments only; every other environment sandbox ones', () => {
    const key = 'FLWSECK_TEST-not-a-real-key-X';
    const prod = withEnv(
      { FLUTTERWAVE_SECRET_KEY: key, APP_ENV: 'production' },
      flutterwaveFromProcess,
    );
    expect(prod.deployment).toBe('production');
    // P-0522: the suspension resume's re-activation comes with the same key.
    expect(typeof prod.subscriptionControl?.activateSubscription).toBe('function');
    expect(prod.flutterwave?.environment).toBe('sandbox');
    for (const appEnv of ['local', 'staging', undefined]) {
      const other = withEnv(
        { FLUTTERWAVE_SECRET_KEY: key, APP_ENV: appEnv },
        flutterwaveFromProcess,
      );
      expect(other.deployment).toBe('sandbox');
      expect(other.flutterwave).not.toBeNull();
    }
  });
});

describe('refundsFromProcess (P-0519)', () => {
  test('each refund client only with its key', () => {
    expect(
      withEnv(
        { FLUTTERWAVE_SECRET_KEY: undefined, REVENUECAT_SECRET_API_KEY: ' ' },
        refundsFromProcess,
      ),
    ).toEqual({ flutterwaveRefunds: null, revenueCatRefunds: null });
    const both = withEnv(
      {
        FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-not-a-real-key-X',
        REVENUECAT_SECRET_API_KEY: 'sk_not_real',
      },
      refundsFromProcess,
    );
    expect(both.flutterwaveRefunds).not.toBeNull();
    expect(both.revenueCatRefunds).not.toBeNull();
  });
});

describe('chargebacksFromProcess (P-0520)', () => {
  test('the chargeback client only with the key', () => {
    for (const key of [undefined, '', '  ']) {
      expect(withEnv({ FLUTTERWAVE_SECRET_KEY: key }, chargebacksFromProcess)).toBeNull();
    }
    const client = withEnv(
      { FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-not-a-real-key-X' },
      chargebacksFromProcess,
    );
    expect(typeof client?.list).toBe('function');
  });
});

describe('trialIdentityFromProcess (P-0513, TRX-300 keyed)', () => {
  test('reads TRIAL_IDENTITY_KEY and APP_ENV; an unset APP_ENV counts as production, so nothing falls back unkeyed', () => {
    expect(
      withEnv(
        { TRIAL_IDENTITY_KEY: ' test-trial-key ', APP_ENV: 'staging' },
        trialIdentityFromProcess,
      ),
    ).toEqual({ secret: 'test-trial-key', appEnv: 'staging' });
    // P-1132: an unset or blank APP_ENV is refused (it used to count as production), so it still
    // never falls back to the unkeyed identity.
    expect(() =>
      withEnv({ TRIAL_IDENTITY_KEY: undefined, APP_ENV: undefined }, trialIdentityFromProcess),
    ).toThrow(/APP_ENV/);
    expect(() =>
      withEnv({ TRIAL_IDENTITY_KEY: '', APP_ENV: ' ' }, trialIdentityFromProcess),
    ).toThrow(/APP_ENV/);
  });
});

describe('the worker trial key with nothing set (review)', () => {
  test('no TRIAL_IDENTITY_KEY and no APP_ENV: no key at all, never the unkeyed fallback', () => {
    const fingerprint = new Uint8Array(32).fill(7);
    // P-1132: with no APP_ENV the run is refused outright, never keyed or unkeyed.
    expect(() =>
      withEnv({ TRIAL_IDENTITY_KEY: undefined, APP_ENV: undefined }, () =>
        trialIdentityKey(fingerprint, trialIdentityFromProcess()),
      ),
    ).toThrow(/APP_ENV/);
    // P-1162 (TRX-936): staging behaves as production, with no unkeyed fallback; local keeps it.
    expect(
      withEnv({ TRIAL_IDENTITY_KEY: undefined, APP_ENV: 'staging' }, () =>
        trialIdentityKey(fingerprint, trialIdentityFromProcess()),
      ),
    ).toBeNull();
    expect(
      withEnv({ TRIAL_IDENTITY_KEY: undefined, APP_ENV: 'local' }, () =>
        trialIdentityKey(fingerprint, trialIdentityFromProcess()),
      )?.length,
    ).toBe(32);
  });
});

describe('billingSyncSignal', () => {
  test('P-1039: a failed clear or publish rejects, so billing.sync can retry and count it', async () => {
    const sent: string[] = [];
    const ok = billingSyncSignal({
      del: (key) => (sent.push(key), Promise.resolve(1)),
      publish: (channel) => (sent.push(channel), Promise.resolve(1)),
    });
    await ok.changed('m1');
    expect(sent).toEqual(['ent:m1', 'ch:user:m1']);
    const down = billingSyncSignal({
      del: () => Promise.reject(new Error('redis down')),
      publish: () => Promise.resolve(0),
    });
    await expect(down.changed('m2')).rejects.toThrow('redis down');
  });
});
