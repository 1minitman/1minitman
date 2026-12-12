import { describe, expect, test } from 'bun:test';
import {
  FACE_TEMPLATE_REF_COLUMN,
  livenessTemplateSettingsFromEnv,
  livenessTemplateSettingsFromProcess,
  PlaceholderTemplateSourceError,
  placeholderTemplateSource,
} from './liveness-template';

// P-0423: the template source placeholder and the settings, without a database.

describe('liveness template settings', () => {
  test('a local key gives a cipher that seals for the face template column', async () => {
    const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
    const settings = livenessTemplateSettingsFromEnv({
      APP_ENV: 'local',
      FIELD_ENCRYPTION_KEY: key,
    });
    expect(settings.cipher).not.toBeNull();
    const sealed = await settings.cipher!.encrypt(
      FACE_TEMPLATE_REF_COLUMN,
      'row-1',
      Uint8Array.from([7]),
    );
    expect([
      ...(await settings.cipher!.decrypt(FACE_TEMPLATE_REF_COLUMN, 'row-1', sealed)),
    ]).toEqual([7]);
    await expect(
      settings.cipher!.decrypt(FACE_TEMPLATE_REF_COLUMN, 'row-2', sealed),
    ).rejects.toThrow();
    expect(settings.source.name).toBe('placeholder');
  });

  test('no key, no cipher; the process settings read the environment', () => {
    expect(livenessTemplateSettingsFromEnv({ APP_ENV: 'local' }).cipher).toBeNull();
    expect(livenessTemplateSettingsFromProcess().source.name).toBe('placeholder');
  });

  test('the placeholder refuses in production and claims no duplicate elsewhere', async () => {
    await expect(
      placeholderTemplateSource('production').fetchTemplate({
        vendor: 'aws',
        vendorSessionId: 's',
      }),
    ).rejects.toBeInstanceOf(PlaceholderTemplateSourceError);
    const local = await placeholderTemplateSource('staging').fetchTemplate({
      vendor: 'aws',
      vendorSessionId: 's9',
    });
    expect(new TextDecoder().decode(local.templateRef)).toBe('placeholder:s9');
    expect(local.dedupeFingerprint).toBeNull();
  });
});
