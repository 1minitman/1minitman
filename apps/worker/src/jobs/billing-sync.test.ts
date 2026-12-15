import { describe, expect, test } from 'bun:test';
import { chargebacksFromProcess, flutterwaveFromProcess, refundsFromProcess } from './billing-sync';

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
      ).toEqual({ flutterwave: null, deployment: 'sandbox' });
    }
  });

  test('production accepts live payments only; every other environment sandbox ones', () => {
    const key = 'FLWSECK_TEST-not-a-real-key-X';
    const prod = withEnv(
      { FLUTTERWAVE_SECRET_KEY: key, APP_ENV: 'production' },
      flutterwaveFromProcess,
    );
    expect(prod.deployment).toBe('production');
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
