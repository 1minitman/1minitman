import { describe, expect, test } from 'bun:test';
import { canonicalRequest, sha256Hex, signatureFor } from '@1minitman/storage';
import { BACKUP_ENCRYPTION_CONTEXT, createKmsDataKeys, KmsError } from './data-keys';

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
