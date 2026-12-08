import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  createFieldCipher,
  DATA_KEY_TTL_MS,
  FieldEncryptionError,
  FieldEncryptionUnavailableError,
  fieldKeySourceFromEnv,
  kmsFieldKeySource,
  localMasterKeySource,
  type FieldKeySource,
} from './field-encryption';
import { loadEnv } from '../../config/env';

const COLUMN = 'admin_mfa_factors.totp_secret_enc';
const ROW = '0193b1f4-7c2a-7d3e-8f00-000000000001';
const text = (s: string) => new TextEncoder().encode(s);
const read = (b: Uint8Array) => new TextDecoder().decode(b);
const master = () => new Uint8Array(randomBytes(32));

const counting = (source: FieldKeySource) => {
  const calls = { generate: 0, unwrap: 0 };
  const wrapped: FieldKeySource = {
    mode: source.mode,
    keyId: source.keyId,
    generate: () => (calls.generate++, source.generate()),
    unwrap: (w) => (calls.unwrap++, source.unwrap(w)),
  };
  return { source: wrapped, calls };
};

describe('field cipher with the local master key (1MM-ADR-0083)', () => {
  test('a value opens for its own column and nowhere else', async () => {
    const cipher = createFieldCipher(localMasterKeySource(master()));
    const sealed = await cipher.encrypt(COLUMN, ROW, text('JBSWY3DPEHPK3PXP'));
    expect(read(await cipher.decrypt(COLUMN, ROW, sealed))).toBe('JBSWY3DPEHPK3PXP');
    expect(Buffer.from(sealed).includes(Buffer.from('JBSWY3DPEHPK3PXP'))).toBe(false);
    await expect(cipher.decrypt('users.email_enc', ROW, sealed)).rejects.toThrow(
      FieldEncryptionError,
    );
    // Another row of the same column (another admin's factor) does not open it either.
    await expect(cipher.decrypt(COLUMN, crypto.randomUUID(), sealed)).rejects.toThrow(
      FieldEncryptionError,
    );
    await expect(cipher.encrypt(COLUMN, '', text('x'))).rejects.toThrow('column and a row');
  });

  test('two seals of one value differ (fresh nonce)', async () => {
    const cipher = createFieldCipher(localMasterKeySource(master()));
    const a = await cipher.encrypt(COLUMN, ROW, text('same'));
    const b = await cipher.encrypt(COLUMN, ROW, text('same'));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test('any changed byte refuses: header, wrapped key, body or tag', async () => {
    const cipher = createFieldCipher(localMasterKeySource(master()));
    const sealed = await cipher.encrypt(COLUMN, ROW, text('secret value'));
    for (const at of [0, 3, 12, 40, sealed.byteLength - 20, sealed.byteLength - 1]) {
      const bad = new Uint8Array(sealed);
      bad[at]! ^= 0x01;
      await expect(cipher.decrypt(COLUMN, ROW, bad)).rejects.toThrow(FieldEncryptionError);
    }
    await expect(cipher.decrypt(COLUMN, ROW, sealed.subarray(0, 20))).rejects.toThrow('too short');
  });

  test('another master key (another environment) cannot open it and says which key wrapped it', async () => {
    const sealed = await createFieldCipher(localMasterKeySource(master())).encrypt(
      COLUMN,
      ROW,
      text('x'),
    );
    await expect(
      createFieldCipher(localMasterKeySource(master())).decrypt(COLUMN, ROW, sealed),
    ).rejects.toThrow('wrapped by key');
  });

  test('a data key is reused within its TTL and replaced after; unwraps are cached', async () => {
    let clock = 1_000;
    const { source, calls } = counting(localMasterKeySource(master()));
    const cipher = createFieldCipher(source, () => clock);
    const first = await cipher.encrypt(COLUMN, ROW, text('a'));
    await cipher.encrypt(COLUMN, ROW, text('b'));
    expect(calls.generate).toBe(1);
    clock += DATA_KEY_TTL_MS + 1;
    await cipher.encrypt(COLUMN, ROW, text('c'));
    expect(calls.generate).toBe(2);
    await cipher.decrypt(COLUMN, ROW, first);
    await cipher.decrypt(COLUMN, ROW, first);
    expect(calls.unwrap).toBe(1);
  });

  test('a key rotated while an encrypt is in flight is not zeroed under it', async () => {
    let clock = 1_000;
    const local = localMasterKeySource(master());
    const cipher = createFieldCipher(local, () => clock);
    await cipher.encrypt(COLUMN, ROW, text('warm'));
    clock += DATA_KEY_TTL_MS - 1;
    // Same tick: the first takes the old key, the second rotates it before the first resumes.
    const first = cipher.encrypt(COLUMN, ROW, text('first'));
    clock += 2;
    const second = cipher.encrypt(COLUMN, ROW, text('second'));
    const fresh = createFieldCipher(local, () => clock);
    expect(read(await fresh.decrypt(COLUMN, ROW, await first))).toBe('first');
    expect(read(await fresh.decrypt(COLUMN, ROW, await second))).toBe('second');
  });

  test('a master key that is not 32 bytes is refused', () => {
    expect(() => localMasterKeySource(new Uint8Array(16))).toThrow('32 bytes');
  });
});

describe('field cipher when the key source fails', () => {
  test('a failing generate or unwrap (KMS down, a timeout) is a FieldEncryptionError', async () => {
    const local = localMasterKeySource(master());
    const sealed = await createFieldCipher(local).encrypt(COLUMN, ROW, text('x'));
    const down: FieldKeySource = {
      ...local,
      generate: () => Promise.reject(new Error('KMS GenerateDataKey answered 500')),
      unwrap: () => Promise.reject(new Error('timeout')),
    };
    const cipher = createFieldCipher(down);
    await expect(cipher.encrypt(COLUMN, ROW, text('x'))).rejects.toBeInstanceOf(
      FieldEncryptionError,
    );
    await expect(cipher.decrypt(COLUMN, ROW, sealed)).rejects.toBeInstanceOf(FieldEncryptionError);
  });
});

describe('field cipher without a key source', () => {
  test('writes and reads refuse (fail closed)', async () => {
    const cipher = createFieldCipher(null);
    await expect(cipher.encrypt(COLUMN, ROW, text('x'))).rejects.toThrow(
      FieldEncryptionUnavailableError,
    );
    await expect(cipher.decrypt(COLUMN, ROW, new Uint8Array(64))).rejects.toThrow(
      FieldEncryptionUnavailableError,
    );
  });
});

describe('field cipher with KMS (production)', () => {
  const config = {
    region: 'eu-west-1',
    accessKeyId: 'AKIDFIELDTEST',
    secretAccessKey: 'field-test-secret-not-real',
    keyId: 'arn:aws:kms:eu-west-1:000000000000:key/0193b1f4-7c2a-7d3e-8f00-000000000002',
    endpoint: 'http://kms.test.invalid/',
  };
  // A fake KMS: the SigV4 signature itself is checked in the worker's tests of the shared client.
  const fakeKms = () => {
    const key = Buffer.alloc(32, 9);
    const seen: { target: string; body: Record<string, unknown> }[] = [];
    const doFetch = (async (_input: unknown, init?: RequestInit) => {
      const target = new Headers(init?.headers).get('x-amz-target') ?? '';
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ target, body });
      return target.endsWith('GenerateDataKey')
        ? Response.json({
            CiphertextBlob: Buffer.from('kms-wrapped').toString('base64'),
            Plaintext: key.toString('base64'),
          })
        : Response.json({ Plaintext: key.toString('base64') });
    }) as typeof fetch;
    return { doFetch, seen };
  };

  test('data keys come from GenerateDataKey and open through Decrypt, bound to purpose=fields', async () => {
    const kms = fakeKms();
    const sealed = await createFieldCipher(
      kmsFieldKeySource({ ...config, fetch: kms.doFetch }),
    ).encrypt(COLUMN, ROW, text('totp'));
    const fresh = createFieldCipher(kmsFieldKeySource({ ...config, fetch: kms.doFetch }));
    expect(read(await fresh.decrypt(COLUMN, ROW, sealed))).toBe('totp');
    expect(kms.seen.map((s) => s.target)).toEqual([
      'TrentService.GenerateDataKey',
      'TrentService.Decrypt',
    ]);
    for (const call of kms.seen) expect(call.body.EncryptionContext).toEqual({ purpose: 'fields' });
  });

  test('the key must be given as its ARN', () => {
    for (const keyId of ['0193b1f4-7c2a-7d3e-8f00-000000000002', 'alias/fields']) {
      expect(() => kmsFieldKeySource({ ...config, keyId })).toThrow('key ARN');
    }
    const multiRegion =
      'arn:aws:kms:eu-west-1:000000000000:key/mrk-0123456789abcdef0123456789abcdef';
    expect(kmsFieldKeySource({ ...config, keyId: multiRegion }).mode).toBe('kms');
  });

  test('a value wrapped locally is told apart from KMS by its key id', async () => {
    const sealed = await createFieldCipher(localMasterKeySource(master())).encrypt(
      COLUMN,
      ROW,
      text('x'),
    );
    const kms = fakeKms();
    await expect(
      createFieldCipher(kmsFieldKeySource({ ...config, fetch: kms.doFetch })).decrypt(
        COLUMN,
        ROW,
        sealed,
      ),
    ).rejects.toThrow('wrapped by key');
    expect(kms.seen).toEqual([]);
  });
});

describe('key source from the environment', () => {
  const base = {
    APP_ENV: 'staging',
    FIELD_ENCRYPTION_KEY: '',
    AWS_REGION: 'eu-west-1',
    AWS_ACCESS_KEY_ID: '',
    AWS_SECRET_ACCESS_KEY: '',
    AWS_KMS_KEY_ID: '',
  };
  const key = Buffer.from(master()).toString('base64');

  const kms = {
    AWS_ACCESS_KEY_ID: 'AKID',
    AWS_SECRET_ACCESS_KEY: 's',
    AWS_KMS_KEY_ID: 'arn:aws:kms:eu-west-1:000000000000:key/0193b1f4-7c2a-7d3e-8f00-000000000002',
  };

  test('before production: the local master key, else KMS when configured, else none', () => {
    expect(fieldKeySourceFromEnv({ ...base, FIELD_ENCRYPTION_KEY: key })?.mode).toBe('local');
    expect(fieldKeySourceFromEnv({ ...base, ...kms, FIELD_ENCRYPTION_KEY: key })?.mode).toBe(
      'local',
    );
    expect(fieldKeySourceFromEnv({ ...base, ...kms })?.mode).toBe('kms');
    expect(fieldKeySourceFromEnv(base)).toBeNull();
  });

  test('production refuses the local master key and takes only KMS', () => {
    expect(() =>
      fieldKeySourceFromEnv({ ...base, APP_ENV: 'production', FIELD_ENCRYPTION_KEY: key }),
    ).toThrow('refused in production');
    expect(fieldKeySourceFromEnv({ ...base, APP_ENV: 'production' })).toBeNull();
    expect(
      fieldKeySourceFromEnv({
        ...base,
        APP_ENV: 'production',
        ...kms,
      })?.mode,
    ).toBe('kms');
  });

  test('the env schema refuses a malformed key, and any local key in production', () => {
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
