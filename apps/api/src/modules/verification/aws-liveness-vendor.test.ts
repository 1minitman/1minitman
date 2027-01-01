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
  awsLivenessVendor({
    client: clientWith(doFetch),
    passConfidence: () => Promise.resolve(mark),
    indexTimeoutMs: () => Promise.resolve(1000),
  });

/** P-1362: answers by the call's target, recording each target and body. */
const routed = (
  answers: Record<string, { status?: number; body: unknown }>,
  seen: { target: string; body: Record<string, unknown> }[] = [],
) =>
  ((_url: URL | string, init?: RequestInit) => {
    const target = (init?.headers as Record<string, string>)['x-amz-target']!.split('.').pop()!;
    seen.push({ target, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const answer = answers[target] ?? { status: 500, body: { __type: 'InternalServerError' } };
    return Promise.resolve(
      new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }),
    );
  }) as typeof fetch;

const SUCCEEDED = { Status: 'SUCCEEDED', Confidence: 95, ReferenceImage: { Bytes: 'aW1hZ2U=' } };
const INDEXED = { FaceRecords: [{ Face: { FaceId: 'face-1' } }] };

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
    const seen: { target: string; body: Record<string, unknown> }[] = [];
    const live = awsLivenessVendor({
      client: clientWith(
        routed(
          { GetFaceLivenessSessionResults: { body: SUCCEEDED }, IndexFaces: { body: INDEXED } },
          seen,
        ),
      ),
      passConfidence: () => {
        asked += 1;
        return Promise.resolve(asked === 1 ? null : 90);
      },
      indexTimeoutMs: () => Promise.resolve(1000),
    });
    expect(await live.fetchResult({ vendorSessionId: 's' })).toEqual({
      result: 'review',
      confidence: 95,
    });
    // P-1362: a review indexes nothing.
    expect(seen.map((call) => call.target)).toEqual(['GetFaceLivenessSessionResults']);
    const passed = await live.fetchResult({ vendorSessionId: 's' });
    expect(passed).toMatchObject({ result: 'pass', confidence: 95 });
    // P-1362: nothing is indexed until the step, holding the claim, asks.
    expect(seen.map((call) => call.target)).toEqual([
      'GetFaceLivenessSessionResults',
      'GetFaceLivenessSessionResults',
    ]);
    expect(await passed.indexFace!()).toBe('face-1');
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

describe("the face template of a pass, inside AWS's window (P-1362)", () => {
  test("a pass's indexFace indexes the result's own image, with no member id, on its own timeout", async () => {
    const seen: { target: string; body: Record<string, unknown> }[] = [];
    let timeoutReads = 0;
    const live = awsLivenessVendor({
      client: clientWith(
        routed(
          { GetFaceLivenessSessionResults: { body: SUCCEEDED }, IndexFaces: { body: INDEXED } },
          seen,
        ),
      ),
      passConfidence: () => Promise.resolve(90),
      indexTimeoutMs: () => {
        timeoutReads += 1;
        return Promise.resolve(1000);
      },
    });
    const passed = await live.fetchResult({ vendorSessionId: 'sess-9' });
    expect(timeoutReads).toBe(0);
    expect(await passed.indexFace!()).toBe('face-1');
    expect(seen).toEqual([
      { target: 'GetFaceLivenessSessionResults', body: { SessionId: 'sess-9' } },
      {
        target: 'IndexFaces',
        body: {
          CollectionId: 'faces',
          Image: { Bytes: 'aW1hZ2U=' },
          MaxFaces: 1,
          QualityFilter: 'AUTO',
          DetectionAttributes: [],
          // P-1368: the index time only (`t<epoch seconds>`), never member data.
          ExternalImageId: expect.stringMatching(/^t\d{10}$/),
        },
      },
    ]);
    expect(timeoutReads).toBe(1);
  });

  test('no image, no face, a refusal or a timeout: indexFace answers null', async () => {
    const cases: [Record<string, { status?: number; body: unknown }>, number][] = [
      [{ GetFaceLivenessSessionResults: { body: { ...SUCCEEDED, ReferenceImage: {} } } }, 1],
      [
        {
          GetFaceLivenessSessionResults: { body: SUCCEEDED },
          IndexFaces: { body: { FaceRecords: [] } },
        },
        2,
      ],
      [
        {
          GetFaceLivenessSessionResults: { body: SUCCEEDED },
          IndexFaces: { status: 400, body: { __type: 'InvalidParameterException' } },
        },
        2,
      ],
    ];
    for (const [answers, calls] of cases) {
      const seen: { target: string; body: Record<string, unknown> }[] = [];
      const passed = await vendor(routed(answers, seen), 90).fetchResult({ vendorSessionId: 's' });
      expect(passed.result).toBe('pass');
      expect(await passed.indexFace!()).toBeNull();
      expect(seen).toHaveLength(calls);
    }
    let call = 0;
    const timedOut = ((_url: URL | string) => {
      call += 1;
      return call === 1
        ? Promise.resolve(new Response(JSON.stringify(SUCCEEDED), { status: 200 }))
        : Promise.reject(new DOMException('timed out', 'TimeoutError'));
    }) as unknown as typeof fetch;
    const passed = await vendor(timedOut, 90).fetchResult({ vendorSessionId: 's' });
    expect(await passed.indexFace!()).toBeNull();
  });

  test('a fail or a review gives nothing to index', async () => {
    const seen: { target: string; body: Record<string, unknown> }[] = [];
    const failed = { ...SUCCEEDED, Confidence: 10 };
    expect(
      await vendor(
        routed({ GetFaceLivenessSessionResults: { body: failed } }, seen),
        90,
      ).fetchResult({ vendorSessionId: 's' }),
    ).toEqual({ result: 'fail', confidence: 10 });
    expect(seen).toHaveLength(1);
  });

  test('discardFace deletes the FaceId from the collection; a refusal throws', async () => {
    const seen: { target: string; body: Record<string, unknown> }[] = [];
    await vendor(routed({ DeleteFaces: { body: { DeletedFaces: ['face-1'] } } }, seen), 90)
      .discardFace!('face-1');
    expect(seen).toEqual([
      { target: 'DeleteFaces', body: { CollectionId: 'faces', FaceIds: ['face-1'] } },
    ]);
    await expect(vendor(routed({}), 90).discardFace!('face-1')).rejects.toBeDefined();
  });
});
