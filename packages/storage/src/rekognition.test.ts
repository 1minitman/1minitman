import { describe, expect, test } from 'bun:test';
import {
  createRekognitionClient,
  REKOGNITION_TARGET_PREFIX,
  RekognitionError,
  rekognitionConfigFromEnv,
  type RekognitionConfig,
} from './rekognition';
import { SIGV4_ALGORITHM } from './sigv4';

// P-1345 (TRX-1120; GAP-MOD06-19): Rekognition's JSON API through the shared signer. A fake
// `fetch` answers as the API does; nothing reaches AWS.

const config: RekognitionConfig = {
  region: 'eu-west-1',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  collectionId: 'faces-test',
  now: () => new Date('2026-12-31T10:00:00Z'),
};

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const fake = (status: number, answer: string) => {
  const seen: Seen[] = [];
  const doFetch = ((input: URL | string, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(new Response(answer, { status }));
  }) as typeof fetch;
  return { seen, doFetch };
};

describe('Rekognition client (P-1345)', () => {
  test('signs a JSON 1.1 POST to the regional endpoint with the RekognitionService target', async () => {
    const aws = fake(200, JSON.stringify({ SessionId: 'abc' }));
    const client = createRekognitionClient({ ...config, fetch: aws.doFetch });
    expect(await client.call('CreateFaceLivenessSession', { Settings: {} })).toEqual({
      SessionId: 'abc',
    });
    const [call] = aws.seen;
    expect(call!.url).toBe('https://rekognition.eu-west-1.amazonaws.com/');
    expect(call!.headers['x-amz-target']).toBe('RekognitionService.CreateFaceLivenessSession');
    expect(call!.headers['content-type']).toBe('application/x-amz-json-1.1');
    expect(call!.headers.authorization).toStartWith(
      `${SIGV4_ALGORITHM} Credential=AKIDEXAMPLE/20261231/eu-west-1/rekognition/aws4_request`,
    );
    expect(call!.body).toEqual({ Settings: {} });
    expect(REKOGNITION_TARGET_PREFIX).toBe('RekognitionService');
    expect(client.collectionId).toBe('faces-test');
  });

  test('a refusal carries the status and the error type only, never the message', async () => {
    const aws = fake(
      400,
      JSON.stringify({
        __type: 'com.amazonaws.rekognition#SessionNotFoundException',
        message: 'arn:aws:rekognition:eu-west-1:123456789012:x',
      }),
    );
    const client = createRekognitionClient({ ...config, fetch: aws.doFetch });
    const error = await client.call('GetFaceLivenessSessionResults', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RekognitionError);
    expect(error).toMatchObject({ status: 400, type: 'SessionNotFoundException' });
    expect(String((error as Error).message)).not.toContain('123456789012');
  });

  test('an error body that is not JSON, or a success that is not, still fails cleanly', async () => {
    const bad = createRekognitionClient({ ...config, fetch: fake(503, 'oops').doFetch });
    await expect(bad.call('X', {})).rejects.toMatchObject({ status: 503, type: 'unknown' });
    const odd = createRekognitionClient({ ...config, fetch: fake(200, '<html>').doFetch });
    await expect(odd.call('X', {})).rejects.toMatchObject({ type: 'unreadable_body' });
  });

  test('the timeout reader is asked on every call', async () => {
    let reads = 0;
    const aws = fake(200, '{}');
    const client = createRekognitionClient({
      ...config,
      fetch: aws.doFetch,
      timeoutMs: () => {
        reads += 1;
        return Promise.resolve(2000);
      },
    });
    await client.call('A', {});
    await client.call('B', {});
    expect(reads).toBe(2);
    // P-1362: a call's own timeout is used instead, and the reader is not asked.
    await client.call('IndexFaces', {}, { timeoutMs: 1000 });
    expect(reads).toBe(2);
    expect(createRekognitionClient({ ...config, endpoint: 'http://fake/' }).region).toBe(
      'eu-west-1',
    );
  });
});

describe('rekognitionConfigFromEnv (P-1345)', () => {
  const env = {
    APP_ENV: 'production',
    AWS_REGION: 'eu-west-1',
    AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'secret',
    AWS_REKOGNITION_COLLECTION_ID: 'faces',
  };

  test('no collection: unset, whatever keys are set (they also serve KMS)', () => {
    expect(rekognitionConfigFromEnv({ ...env, AWS_REKOGNITION_COLLECTION_ID: ' ' })).toBeNull();
  });

  test('every setting: the config', () => {
    expect(rekognitionConfigFromEnv(env)).toMatchObject({
      region: 'eu-west-1',
      collectionId: 'faces',
    });
  });

  test('a collection without a complete key: refused in production, unset elsewhere', () => {
    for (const missing of ['AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const) {
      expect(() => rekognitionConfigFromEnv({ ...env, [missing]: '' })).toThrow(RekognitionError);
      expect(rekognitionConfigFromEnv({ ...env, APP_ENV: 'staging', [missing]: '' })).toBeNull();
    }
  });
});
