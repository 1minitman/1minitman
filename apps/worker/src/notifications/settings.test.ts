import { describe, expect, test } from 'bun:test';
import { CONSOLE_PROVIDER, RESEND_PROVIDER, SenderError } from '@1minitman/messaging';
import { deliverySettingsFromEnv, deliverySettingsFromProcess } from './settings';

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

  test('APP_ENV defaults to local', () => {
    expect(deliverySettingsFromEnv({}, () => {}).sender.provider).toBe(CONSOLE_PROVIDER);
  });

  test('deliverySettingsFromProcess reads this process; the console sink writes to stdout', async () => {
    expect(deliverySettingsFromProcess().sender.provider).toBeString();
    const sink = deliverySettingsFromEnv({ APP_ENV: 'local' });
    expect(
      (await sink.sender.send({ to: 'synthetic@example.test', subject: 's', text: 't' })).provider,
    ).toBe(CONSOLE_PROVIDER);
  });
});
