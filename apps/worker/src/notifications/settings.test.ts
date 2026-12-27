import { describe, expect, test } from 'bun:test';
import {
  CONSOLE_PROVIDER,
  EXPO_PROVIDER,
  RESEND_PROVIDER,
  SenderError,
  TERMII_PROVIDER,
  TWILIO_PROVIDER,
} from '@1minitman/messaging';
import { SMS_SEND_TIMEOUT_MS } from './deliver';
import type { InboxRedis } from './inbox-signal';
import { deliverySettingsFromEnv, deliverySettingsFromProcess } from './settings';

/** Synthetic Twilio settings: SID-shaped, all zeros and ones, never a real account. */
const TWILIO = {
  TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
  TWILIO_AUTH_TOKEN: 'synthetic',
  TWILIO_MESSAGING_SERVICE_SID: `MG${'1'.repeat(32)}`,
};
const providers = (settings: ReturnType<typeof deliverySettingsFromEnv>) =>
  Object.fromEntries(
    Object.entries(settings.smsSenders).map(([vendor, sender]) => [vendor, sender.provider]),
  );

// MOD-11-WRK-01a (TRX-149, decisions (c) and (d)): what notifications.deliver reads from the
// process when a run starts.

const key = Buffer.from(new Uint8Array(32).fill(3)).toString('base64');

describe('deliverySettingsFromEnv', () => {
  test('Resend with its key and sender, the local field key and both link bases', () => {
    const deps = deliverySettingsFromEnv({
      APP_ENV: 'staging',
      RESEND_API_KEY: 're_test',
      EMAIL_FROM: '1minitman <no-reply@example.test>',
      FIELD_ENCRYPTION_KEY: key,
      ADMIN_CONSOLE_ORIGIN: ' https://admin.example.test ',
      PUBLIC_SITE_URL: 'https://www.example.test',
    });
    expect(deps.sender.provider).toBe(RESEND_PROVIDER);
    expect(deps.cipher).not.toBeNull();
    expect(deps.consoleOrigin).toBe('https://admin.example.test');
    expect(deps.siteUrl).toBe('https://www.example.test');
  });

  test('push goes through Expo everywhere, with or without the access token (TRX-191)', () => {
    for (const env of [
      { APP_ENV: 'local' },
      { APP_ENV: 'staging' },
      { APP_ENV: 'production', EXPO_PUSH_ACCESS_TOKEN: 'synthetic-access' },
    ]) {
      expect(deliverySettingsFromEnv(env, () => {}).push?.provider).toBe(EXPO_PROVIDER);
    }
  });

  test('local without vendor keys prints to the console sink', async () => {
    const lines: string[] = [];
    const deps = deliverySettingsFromEnv({ APP_ENV: 'local' }, (line) => lines.push(line));
    expect(deps.sender.provider).toBe(CONSOLE_PROVIDER);
    await deps.sender.send({ to: 'a@example.test', subject: 's', text: 't' });
    expect(lines).toHaveLength(1);
    expect(deps.cipher).toBeNull();
    expect(deps.consoleOrigin).toBeUndefined();
    expect(deps.siteUrl).toBeUndefined();
  });

  test('a hosted environment without vendor keys gets a sender that refuses, naming them', async () => {
    const deps = deliverySettingsFromEnv({ APP_ENV: 'staging', RESEND_API_KEY: 're_test' });
    const refused = await deps.sender
      .send({ to: 'a@example.test', subject: 's', text: 't' })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SenderError);
    expect((refused as SenderError).failure).toBe('not_configured');
    expect((refused as SenderError).message).toContain('EMAIL_FROM');
    expect((refused as SenderError).message).not.toContain('RESEND_API_KEY');
  });

  test('APP_ENV is required: none is refused, never read as local (P-1132)', () => {
    expect(() => deliverySettingsFromEnv({}, () => {})).toThrow(/APP_ENV/);
    expect(deliverySettingsFromEnv({ APP_ENV: 'local' }, () => {}).sender.provider).toBe(
      CONSOLE_PROVIDER,
    );
  });

  test('deliverySettingsFromProcess reads this process; the console sink writes to stdout', async () => {
    const fromProcess = deliverySettingsFromProcess();
    expect(fromProcess.sender.provider).toBeString();
    fromProcess.inbox?.close();
    const sink = deliverySettingsFromEnv({ APP_ENV: 'local' });
    expect(
      (await sink.sender.send({ to: 'synthetic@example.test', subject: 's', text: 't' })).provider,
    ).toBe(CONSOLE_PROVIDER);
  });
});

describe('SMS and the inbox signal (MOD-11-WRK-01b, TRX-151)', () => {
  const fakeRedis = () => {
    const calls: string[] = [];
    const redis: InboxRedis = {
      del: async (key) => calls.push(`del ${key}`),
      publish: async (channel) => calls.push(`publish ${channel}`),
      close: () => calls.push('close'),
    };
    return { calls, redis };
  };

  test('Termii with all three settings; Redis from REDIS_URL', async () => {
    const { calls, redis } = fakeRedis();
    const urls: string[] = [];
    const deps = deliverySettingsFromEnv(
      {
        APP_ENV: 'staging',
        TERMII_API_KEY: 'synthetic',
        TERMII_SENDER_ID: 'Synthetic',
        TERMII_BASE_URL: 'https://termii.example.test',
        REDIS_URL: 'redis://localhost:6379',
      },
      () => {},
      (url) => {
        urls.push(url);
        return redis;
      },
    );
    expect(providers(deps)).toEqual({ [TERMII_PROVIDER]: TERMII_PROVIDER });
    expect(urls).toEqual(['redis://localhost:6379']);
    await deps.inbox?.changed('u1');
    deps.inbox?.close();
    expect(calls).toEqual(['del badge:u1', 'publish ch:user:u1', 'close']);
  });

  test('local prints SMS to the console sink for both vendors, never Twilio; no Redis means no signal', async () => {
    const lines: string[] = [];
    const deps = deliverySettingsFromEnv({ APP_ENV: 'local', ...TWILIO }, (line) =>
      lines.push(line),
    );
    expect(providers(deps)).toEqual({
      [TERMII_PROVIDER]: CONSOLE_PROVIDER,
      [TWILIO_PROVIDER]: CONSOLE_PROVIDER,
    });
    await deps.smsSenders[TWILIO_PROVIDER]?.send({ to: '+2348000000000', body: 'b' });
    expect(lines).toHaveLength(1);
    expect(deps.inbox).toBeNull();
  });

  test('local keeps a configured Termii; the console sink fills only the missing vendor', () => {
    const deps = deliverySettingsFromEnv(
      {
        APP_ENV: 'local',
        TERMII_API_KEY: 'synthetic',
        TERMII_SENDER_ID: 'Synthetic',
        TERMII_BASE_URL: 'https://termii.example.test',
      },
      () => {},
    );
    expect(providers(deps)).toEqual({
      [TERMII_PROVIDER]: TERMII_PROVIDER,
      [TWILIO_PROVIDER]: CONSOLE_PROVIDER,
    });
  });

  test('a hosted environment has a sender only for a vendor whose settings are all there', () => {
    const partial = { APP_ENV: 'staging', TERMII_API_KEY: 'synthetic' };
    expect(providers(deliverySettingsFromEnv(partial))).toEqual({});
    expect(providers(deliverySettingsFromEnv({ ...partial, ...TWILIO }))).toEqual({
      [TWILIO_PROVIDER]: TWILIO_PROVIDER,
    });
    const { TWILIO_AUTH_TOKEN: _token, ...noToken } = TWILIO;
    expect(providers(deliverySettingsFromEnv({ APP_ENV: 'staging', ...noToken }))).toEqual({});
  });

  test('Twilio (GAP-MOD11-18): the from-number outside production only; a malformed SID gives no sender', () => {
    const { TWILIO_MESSAGING_SERVICE_SID: _service, ...account } = TWILIO;
    const number = { ...account, TWILIO_FROM_NUMBER: '+15005550006' };
    expect(providers(deliverySettingsFromEnv({ APP_ENV: 'staging', ...number }))).toEqual({
      [TWILIO_PROVIDER]: TWILIO_PROVIDER,
    });
    expect(providers(deliverySettingsFromEnv({ APP_ENV: 'production', ...number }))).toEqual({});
    expect(providers(deliverySettingsFromEnv({ APP_ENV: 'production', ...TWILIO }))).toEqual({
      [TWILIO_PROVIDER]: TWILIO_PROVIDER,
    });
    const malformed = { ...TWILIO, TWILIO_ACCOUNT_SID: 'ACnot-a-sid' };
    expect(providers(deliverySettingsFromEnv({ APP_ENV: 'staging', ...malformed }))).toEqual({});
  });
});

describe('the send timeout (P-1005)', () => {
  test('vendors.default.timeout_ms as the job read it, else the coded 10 s', () => {
    expect(deliverySettingsFromEnv({ APP_ENV: 'local' }, () => {}).sendTimeoutMs).toBe(
      SMS_SEND_TIMEOUT_MS,
    );
    expect(
      deliverySettingsFromEnv({ APP_ENV: 'local' }, () => {}, undefined, 4000).sendTimeoutMs,
    ).toBe(4000);
  });
});
