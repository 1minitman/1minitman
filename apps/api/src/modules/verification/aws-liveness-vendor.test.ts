import { describe, expect, test } from 'bun:test';
import { createRekognitionClient } from '@1minitman/storage';
import { ProblemError } from '../../platform/errors';
import {
  AWS_LIVENESS_VENDOR,
  awsLivenessVendor,
  livenessResultOf,
  passConfidenceOf,
} from './infrastructure/aws-liveness-vendor';

// P-1345 (TRX-1120; GAP-MOD06-19): the AWS Face Liveness adapter. A fake `fetch` answers as
// Rekognition does (CreateFaceLivenessSession, GetFaceLivenessSessionResults); nothing reaches AWS.

const answering = (status: number, body: unknown, seen: string[] = []) =>
  ((_url: URL | string, init?: RequestInit) => {
    seen.push((init?.headers as Record<string, string>)['x-amz-target']!);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;

const clientWith = (doFetch: typeof fetch) =>
  createRekognitionClient({
    region: 'eu-west-1',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    collectionId: 'faces',
    fetch: doFetch,
  });

const vendor = (doFetch: typeof fetch, mark: number | null) =>
  awsLivenessVendor({ client: clientWith(doFetch), passConfidence: () => Promise.resolve(mark) });

describe('the AWS liveness result (P-1345)', () => {
  test('with no pass mark set, a succeeded session never passes: it goes to review', () => {
    for (const confidence of [0, 50, 99.9, 100]) {
      expect(livenessResultOf({ Status: 'SUCCEEDED', Confidence: confidence }, null)).toEqual({
        result: 'review',
        confidence,
      });
    }
    // A succeeded session without a score is never passed either.
    expect(livenessResultOf({ Status: 'SUCCEEDED' }, 90).result).toBe('review');
  });

  test('with a pass mark: at or above passes, below fails', () => {
    expect(livenessResultOf({ Status: 'SUCCEEDED', Confidence: 90 }, 90).result).toBe('pass');
    expect(livenessResultOf({ Status: 'SUCCEEDED', Confidence: 89.99 }, 90).result).toBe('fail');
  });

  test('failed and expired fail; created and in progress are still running', () => {
    expect(livenessResultOf({ Status: 'FAILED', Confidence: 99 }, 10).result).toBe('fail');
    expect(livenessResultOf({ Status: 'EXPIRED' }, 10).result).toBe('fail');
    expect(livenessResultOf({ Status: 'CREATED' }, 10).result).toBe('pending');
    expect(livenessResultOf({ Status: 'IN_PROGRESS' }, 10).result).toBe('pending');
  });

  test('a status AWS does not document is never a pass', () => {
    expect(() => livenessResultOf({ Status: 'MAYBE', Confidence: 100 }, 0)).toThrow(ProblemError);
  });

  test('the pass mark reads only a number from 0 to 100', () => {
    expect(passConfidenceOf(80)).toBe(80);
    for (const value of [null, undefined, '80', -1, 101, Number.NaN]) {
      expect(passConfidenceOf(value)).toBeNull();
    }
  });
});

describe('awsLivenessVendor (P-1345)', () => {
  test('opens a session and gives the device the session id and region', async () => {
    const seen: string[] = [];
    const opened = await vendor(answering(200, { SessionId: 'sess-1' }, seen), null).createSession({
      memberId: 'm',
    });
    expect(opened).toEqual({
      vendorSessionId: 'sess-1',
      client: { vendor: AWS_LIVENESS_VENDOR, sessionId: 'sess-1', region: 'eu-west-1' },
    });
    expect(seen).toEqual(['RekognitionService.CreateFaceLivenessSession']);
  });

  test('an answer without a session id is a provider error', async () => {
    await expect(
      vendor(answering(200, {}), null).createSession({ memberId: 'm' }),
    ).rejects.toMatchObject({ code: 'provider_error' });
  });

  test('reads the result with the pass mark asked on every result', async () => {
    let asked = 0;
    const live = awsLivenessVendor({
      client: clientWith(answering(200, { Status: 'SUCCEEDED', Confidence: 95 })),
      passConfidence: () => {
        asked += 1;
        return Promise.resolve(asked === 1 ? null : 90);
      },
    });
    expect(await live.fetchResult({ vendorSessionId: 's' })).toEqual({
      result: 'review',
      confidence: 95,
    });
    expect(await live.fetchResult({ vendorSessionId: 's' })).toEqual({
      result: 'pass',
      confidence: 95,
    });
  });

  test('AWS refusing is a 502, a timeout a 504; neither passes anyone', async () => {
    const refused = vendor(answering(429, { __type: 'ThrottlingException' }), 0);
    await expect(refused.fetchResult({ vendorSessionId: 's' })).rejects.toMatchObject({
      code: 'provider_error',
    });
    await expect(refused.createSession({ memberId: 'm' })).rejects.toMatchObject({
      code: 'provider_error',
    });
    const timedOut = vendor(
      (() =>
        Promise.reject(new DOMException('timed out', 'TimeoutError'))) as unknown as typeof fetch,
      0,
    );
    await expect(timedOut.fetchResult({ vendorSessionId: 's' })).rejects.toMatchObject({
      code: 'provider_timeout',
    });
    const broken = vendor(
      (() => Promise.reject(new TypeError('boom'))) as unknown as typeof fetch,
      0,
    );
    await expect(broken.fetchResult({ vendorSessionId: 's' })).rejects.toBeInstanceOf(TypeError);
  });
});
