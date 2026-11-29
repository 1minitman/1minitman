import { describe, expect, test } from 'bun:test';
import { canonicalRequest, sha256Hex, signatureFor } from '@1minitman/storage';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  BACKUP_ENCRYPTION_CONTEXT,
  createKeyPairDataKeys,
  createKmsDataKeys,
  type DataKeys,
  generateKeyPairText,
  KEYPAIR_WRAPPED_BYTES,
  KeyPairError,
  KmsError,
  parsePrivateKey,
  parsePublicKey,
  PrivateKeyMissingError,
} from './data-keys';
import { decryptStream, encryptStream, KeyModeMismatchError, unwrapWith } from './envelope';

// The KMS adapter against a fake KMS that checks the SigV4 signature (service `kms`) the way AWS
// does, from the headers actually sent. Never the real KMS.
const secret = 'kms-test-secret-not-real';
const config = {
  region: 'eu-west-1',
  accessKeyId: 'AKIDKMSTEST',
  secretAccessKey: secret,
  keyId: 'arn:aws:kms:eu-west-1:000000000000:key/test',
  endpoint: 'http://kms.test.invalid/',
  now: () => new Date('2026-11-28T02:00:00Z'),
};
const plaintext = Buffer.alloc(32, 7);
const blob = Buffer.from('wrapped-by-kms');

const fakeKms = (answer?: (target: string, body: Record<string, unknown>) => Response) => {
  const seen: { target: string; body: Record<string, unknown> }[] = [];
  const doFetch = (async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = String(init?.body);
    const auth = headers.get('authorization') ?? '';
    const match = /Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(auth);
    if (!match) return new Response('{}', { status: 403 });
    const [, credential, signedHeaders, signature] = match;
    const [, , region, service] = credential!.split('/');
    const signed: Record<string, string> = { host: url.host };
    for (const name of signedHeaders!.split(';')) {
      if (name !== 'host') signed[name] = headers.get(name) ?? '';
    }
    const { text } = canonicalRequest({
      method: 'POST',
      path: url.pathname,
      query: {},
      headers: signed,
      payloadHash: sha256Hex(body),
    });
    const expected = signatureFor(
      { accessKeyId: config.accessKeyId, secretAccessKey: secret, region: region!, service },
      headers.get('x-amz-date') ?? '',
      text,
    );
    if (
      service !== 'kms' ||
      expected !== signature ||
      headers.get('x-amz-content-sha256') !== sha256Hex(body)
    ) {
      return Response.json({ __type: 'InvalidSignatureException' }, { status: 400 });
    }
    const target = headers.get('x-amz-target') ?? '';
    const parsed = JSON.parse(body) as Record<string, unknown>;
    seen.push({ target, body: parsed });
    if (answer) return answer(target, parsed);
    return target.endsWith('GenerateDataKey')
      ? Response.json({
          CiphertextBlob: blob.toString('base64'),
          Plaintext: plaintext.toString('base64'),
        })
      : Response.json({ Plaintext: plaintext.toString('base64') });
  }) as typeof fetch;
  return { doFetch, seen };
};

describe('KMS data keys', () => {
  test('GenerateDataKey and Decrypt are signed for kms and carry the key and the context', async () => {
    const kms = fakeKms();
    const keys = createKmsDataKeys({ ...config, fetch: kms.doFetch });
    expect(keys.mode).toBe('kms');
    const { key, wrapped } = await keys.generate();
    expect(Buffer.from(key)).toEqual(plaintext);
    expect(Buffer.from(wrapped)).toEqual(blob);
    expect(Buffer.from(await keys.unwrap(wrapped))).toEqual(plaintext);
    expect(kms.seen.map((call) => call.target)).toEqual([
      'TrentService.GenerateDataKey',
      'TrentService.Decrypt',
    ]);
    expect(kms.seen[0]?.body).toEqual({
      KeyId: config.keyId,
      KeySpec: 'AES_256',
      EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
    });
    expect(kms.seen[1]?.body).toMatchObject({
      CiphertextBlob: blob.toString('base64'),
      EncryptionContext: BACKUP_ENCRYPTION_CONTEXT,
    });
  });

  test('a refusal names the error type only, never the message or a secret', async () => {
    const kms = fakeKms(() =>
      Response.json(
        { __type: 'com.amazon#AccessDeniedException', message: `denied for ${config.keyId}` },
        { status: 400 },
      ),
    );
    const error = await createKmsDataKeys({ ...config, fetch: kms.doFetch })
      .generate()
      .then(
        () => new Error('expected a refusal'),
        (caught: unknown) => caught as Error,
      );
    expect(error).toBeInstanceOf(KmsError);
    expect(error.message).toBe('KMS GenerateDataKey answered 400 (AccessDeniedException)');
    expect(error.message).not.toContain(secret);
  });

  test('a wrong secret fails the signature check', async () => {
    const kms = fakeKms();
    const keys = createKmsDataKeys({ ...config, secretAccessKey: 'other', fetch: kms.doFetch });
    await expect(keys.generate()).rejects.toThrow('InvalidSignatureException');
  });

  test('a key that is not 32 bytes is refused', async () => {
    const kms = fakeKms(() =>
      Response.json({ CiphertextBlob: 'eA==', Plaintext: Buffer.alloc(16).toString('base64') }),
    );
    await expect(createKmsDataKeys({ ...config, fetch: kms.doFetch }).generate()).rejects.toThrow(
      'not 32 bytes',
    );
  });
});

describe('key-pair data keys', () => {
  const pair = generateKeyPairText();
  const sealer = createKeyPairDataKeys({ publicKey: pair.publicKey });
  const opener = createKeyPairDataKeys({ privateKey: pair.privateKey });

  test('a key sealed to the public key opens with the private key, never reusing a wrap', async () => {
    expect(sealer.mode).toBe('keypair');
    // Both halves name the same pair by the key id `backup:keygen` prints.
    expect(sealer.keyId).toBe(pair.keyId);
    expect(opener.keyId).toBe(pair.keyId);
    const first = await sealer.generate();
    const second = await sealer.generate();
    expect(first.key.byteLength).toBe(32);
    expect(first.wrapped.byteLength).toBe(KEYPAIR_WRAPPED_BYTES);
    expect(Buffer.from(first.key)).not.toEqual(Buffer.from(second.key));
    expect(Buffer.from(first.wrapped)).not.toEqual(Buffer.from(second.wrapped));
    // The wrapped form names the key pair, so a restore can say which key it needs.
    expect(Buffer.from(first.wrapped.subarray(1, 9)).toString('hex')).toBe(pair.keyId);
    expect(Buffer.from(await opener.unwrap(first.wrapped))).toEqual(Buffer.from(first.key));
    expect(Buffer.from(await opener.unwrap(second.wrapped))).toEqual(Buffer.from(second.key));
  });

  test('the worker side (public key only) cannot unwrap: a typed, clear error', async () => {
    const { wrapped } = await sealer.generate();
    const error = await sealer.unwrap(wrapped).then(
      () => new Error('expected a refusal'),
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(PrivateKeyMissingError);
    expect(error).toBeInstanceOf(KeyPairError);
    expect(error.message).toContain('BACKUP_PRIVATE_KEY');
  });

  test('another private key is refused by key id, an altered wrap by its tag', async () => {
    const { wrapped } = await sealer.generate();
    const other = createKeyPairDataKeys({ privateKey: generateKeyPairText().privateKey });
    await expect(other.unwrap(wrapped)).rejects.toThrow(
      `the dump was wrapped for key ${pair.keyId}, not for this private key`,
    );
    for (const at of [0, 12, 50, KEYPAIR_WRAPPED_BYTES - 1]) {
      const altered = new Uint8Array(wrapped);
      altered[at]! ^= 1;
      await expect(opener.unwrap(altered)).rejects.toBeInstanceOf(KeyPairError);
    }
    // A key id forged to match still fails: the key id is authenticated with the sealed key.
    const forged = new Uint8Array((await other.generate()).wrapped);
    forged.set(wrapped.subarray(1, 9), 1);
    await expect(opener.unwrap(forged)).rejects.toThrow('failed authentication');
    // A KMS CiphertextBlob is not a key-pair wrap.
    await expect(opener.unwrap(new Uint8Array(blob))).rejects.toThrow(
      'not a key-pair wrapped data key',
    );
  });

  test('keys parse from base64 or PEM; a private key is never taken as the public key', () => {
    const publicPem = createPublicKey(parsePrivateKey(pair.privateKey))
      .export({ format: 'pem', type: 'spki' })
      .toString();
    const privatePem = parsePrivateKey(pair.privateKey)
      .export({ format: 'pem', type: 'pkcs8' })
      .toString();
    expect(parsePublicKey(publicPem).asymmetricKeyType).toBe('x25519');
    expect(parsePrivateKey(privatePem).asymmetricKeyType).toBe('x25519');
    expect(() => parsePublicKey(privatePem)).toThrow('not an X25519 public key');
    expect(() => parsePublicKey('c2hvcnQ=')).toThrow('not an X25519 key');
    expect(() => parsePrivateKey('c2hvcnQ=')).toThrow('not an X25519 key');
    const ed25519 = generateKeyPairSync('ed25519');
    expect(() =>
      parsePublicKey(ed25519.publicKey.export({ format: 'pem', type: 'spki' }).toString()),
    ).toThrow('not an X25519 public key');
    expect(() =>
      parsePrivateKey(ed25519.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()),
    ).toThrow('not an X25519 private key');
    // Both halves given: they must be one pair.
    expect(createKeyPairDataKeys({ publicKey: publicPem, privateKey: pair.privateKey }).mode).toBe(
      'keypair',
    );
    expect(() =>
      createKeyPairDataKeys({
        publicKey: generateKeyPairText().publicKey,
        privateKey: pair.privateKey,
      }),
    ).toThrow('not one key pair');
    expect(() => createKeyPairDataKeys({})).toThrow('needs BACKUP_PUBLIC_KEY');
  });

  test('a keypair-sealed dump restores; a kms-sealed one is refused by the key-pair restore', async () => {
    const plain = new TextEncoder().encode('PGDMP key pair round trip');
    const collect = async (source: AsyncIterable<Uint8Array>) => {
      const out: Uint8Array[] = [];
      for await (const part of source) out.push(part);
      return Buffer.concat(out);
    };
    const seal = async (keys: DataKeys) => {
      const { key, wrapped } = await keys.generate();
      return collect(encryptStream([plain], key, { mode: keys.mode, bytes: wrapped }));
    };
    const sealed = await seal(sealer);
    expect(await collect(decryptStream([sealed], unwrapWith(opener)))).toEqual(Buffer.from(plain));
    const kms = createKmsDataKeys({ ...config, fetch: fakeKms().doFetch });
    const kmsSealed = await seal(kms);
    await expect(collect(decryptStream([kmsSealed], unwrapWith(opener)))).rejects.toBeInstanceOf(
      KeyModeMismatchError,
    );
    await expect(collect(decryptStream([sealed], unwrapWith(kms)))).rejects.toBeInstanceOf(
      KeyModeMismatchError,
    );
  });
});
