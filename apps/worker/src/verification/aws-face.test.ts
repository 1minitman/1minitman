import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { RekognitionError, type RekognitionClient } from '@1minitman/storage';
import {
  AWS_REKOGNITION_VENDOR,
  awsDuplicateSearch,
  awsFaceMatcher,
  awsLivenessVendor,
  awsTemplateSource,
  SEARCH_MAX_FACES,
  thresholdOf,
} from './aws-face';

// P-1360 (TRX-1135): the worker's AWS face adapters against a fake client. No call leaves the test.

interface Call {
  action: string;
  body: Record<string, unknown>;
}

const fakeClient = (answer: (action: string, body: Record<string, unknown>) => unknown) => {
  const calls: Call[] = [];
  const client: RekognitionClient = {
    region: 'eu-west-1',
    collectionId: 'faces',
    call: <T>(action: string, body: object): Promise<T> => {
      calls.push({ action, body: body as Record<string, unknown> });
      try {
        return Promise.resolve(answer(action, body as Record<string, unknown>) as T);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  return { client, calls };
};

const jpeg = { name: 'review', mime: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) };

describe('awsTemplateSource', () => {
  // P-1362: the FaceId is read from the session (aws-face.integration.test.ts); another vendor's
  // session never reaches the database.
  test("another vendor's session keeps the placeholder's answer", async () => {
    const database = {} as Database;
    await expect(
      awsTemplateSource({ database, cipher: null, appEnv: 'production' }).fetchTemplate({
        vendor: 'placeholder',
        vendorSessionId: 's',
      }),
    ).rejects.toThrow(/GAP-MOD06-19/);
    const local = await awsTemplateSource({
      database,
      cipher: null,
      appEnv: 'local',
    }).fetchTemplate({ vendor: 'placeholder', vendorSessionId: 's' });
    expect(new TextDecoder().decode(local.templateRef)).toBe('placeholder:s');
  });
});

describe('awsLivenessVendor', () => {
  test('a template is deleted from the collection by its FaceId', async () => {
    const { client, calls } = fakeClient(() => ({ DeletedFaces: ['face-1'] }));
    await awsLivenessVendor(client).deleteTemplate({
      vendor: AWS_REKOGNITION_VENDOR,
      templateRef: new TextEncoder().encode('face-1'),
    });
    expect(calls).toEqual([
      { action: 'DeleteFaces', body: { CollectionId: 'faces', FaceIds: ['face-1'] } },
    ]);
  });

  test("a session video and another vendor's template need no call", async () => {
    const { client, calls } = fakeClient(() => ({}));
    const vendor = awsLivenessVendor(client);
    await vendor.deleteSessionVideo({ vendor: AWS_REKOGNITION_VENDOR, vendorSessionId: 's' });
    await vendor.deleteTemplate({ vendor: 'placeholder', templateRef: new Uint8Array([1]) });
    expect(calls).toEqual([]);
  });

  test('an AWS refusal throws, so the deletion is retried', async () => {
    const { client } = fakeClient(() => {
      throw new RekognitionError('DeleteFaces', 500, 'InternalServerError');
    });
    await expect(
      awsLivenessVendor(client).deleteTemplate({
        vendor: AWS_REKOGNITION_VENDOR,
        templateRef: new TextEncoder().encode('face-1'),
      }),
    ).rejects.toBeInstanceOf(RekognitionError);
  });
});

describe('awsFaceMatcher', () => {
  const matcherWith = (
    answer: (action: string, body: Record<string, unknown>) => unknown,
    options: { threshold?: number | null; faceId?: string | null } = {},
  ) => {
    const { client, calls } = fakeClient(answer);
    const matcher = awsFaceMatcher({
      client,
      faceIdOf: () => Promise.resolve(options.faceId === undefined ? 'face-1' : options.faceId),
      threshold: () => Promise.resolve(options.threshold === undefined ? 90 : options.threshold),
    });
    return { matcher, calls };
  };
  const review = { result: 'manual_review' as const, score: null, faceCount: null };

  test("the member's own face at or above the mark is a match, with its similarity", async () => {
    const { matcher, calls } = matcherWith(() => ({
      FaceMatches: [
        { Similarity: 97.5, Face: { FaceId: 'someone-else' } },
        { Similarity: 93.25, Face: { FaceId: 'face-1' } },
      ],
    }));
    expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg })).toEqual({
      result: 'match',
      score: 93.25,
      faceCount: null,
    });
    expect(calls).toEqual([
      {
        action: 'SearchFacesByImage',
        body: {
          CollectionId: 'faces',
          Image: { Bytes: 'AQID' },
          FaceMatchThreshold: 90,
          MaxFaces: SEARCH_MAX_FACES,
          QualityFilter: 'AUTO',
        },
      },
    ]);
  });

  test('only other faces, or none, go to a person: never no_match (GAP-MOD06-35)', async () => {
    for (const found of [
      { FaceMatches: [{ Similarity: 99, Face: { FaceId: 'someone-else' } }] },
      { FaceMatches: [] },
      {},
    ]) {
      const { matcher } = matcherWith(() => found);
      expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg })).toEqual(
        review,
      );
    }
  });

  test('no face in the picture goes to a person', async () => {
    const { matcher } = matcherWith(() => {
      throw new RekognitionError('SearchFacesByImage', 400, 'InvalidParameterException');
    });
    expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg })).toEqual(review);
  });

  test('any other AWS refusal throws, so the attempt is retried', async () => {
    const { matcher } = matcherWith(() => {
      throw new RekognitionError('SearchFacesByImage', 400, 'ThrottlingException');
    });
    await expect(
      matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg }),
    ).rejects.toBeInstanceOf(RekognitionError);
  });

  test('with no mark set, no call is made and the photo goes to a person (Q4)', async () => {
    const { matcher, calls } = matcherWith(() => ({}), { threshold: null });
    expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg })).toEqual(review);
    expect(calls).toEqual([]);
  });

  test('without a FaceId at AWS, no call is made and the photo goes to a person', async () => {
    const { matcher, calls } = matcherWith(() => ({}), { faceId: null });
    expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: jpeg })).toEqual(review);
    expect(calls).toEqual([]);
  });

  test('a clip, or a file the image API cannot read, goes to a person (GAP-MOD06-37)', async () => {
    const { matcher, calls } = matcherWith(() => ({}));
    const video = { name: 'review', mime: 'video/mp4', bytes: new Uint8Array([1]) };
    const webp = { name: 'review', mime: 'image/webp', bytes: new Uint8Array([1]) };
    expect(await matcher.compare({ userId: 'u', kind: 'clip', rendition: video })).toEqual(review);
    expect(await matcher.compare({ userId: 'u', kind: 'clip', rendition: jpeg })).toEqual(review);
    expect(await matcher.compare({ userId: 'u', kind: 'photo', rendition: webp })).toEqual(review);
    expect(calls).toEqual([]);
    const png = { name: 'review', mime: 'image/png', bytes: new Uint8Array([1]) };
    const { matcher: other, calls: pngCalls } = matcherWith(() => ({}));
    await other.compare({ userId: 'u', kind: 'photo', rendition: png });
    expect(pngCalls).toHaveLength(1);
  });
});

test('thresholdOf: a number from 0 to 100, else not set', () => {
  expect(thresholdOf(null)).toBeNull();
  expect(thresholdOf('90')).toBeNull();
  expect(thresholdOf(-1)).toBeNull();
  expect(thresholdOf(100.5)).toBeNull();
  expect(thresholdOf(Number.NaN)).toBeNull();
  expect(thresholdOf(0)).toBe(0);
  expect(thresholdOf(88.5)).toBe(88.5);
  expect(thresholdOf(100)).toBe(100);
});

describe('awsDuplicateSearch (P-1467, GAP-MOD06-36)', () => {
  test('SearchFaces with the FaceId at the threshold; every other face back, never the own', async () => {
    const { client, calls } = fakeClient(() => ({
      FaceMatches: [
        { Similarity: 93.2, Face: { FaceId: 'other-1' } },
        { Similarity: 99.9, Face: { FaceId: 'own' } },
        { Face: { FaceId: 'other-2' } },
        { Similarity: 90 },
      ],
    }));
    const search = awsDuplicateSearch({
      client,
      threshold: () => Promise.resolve(80),
      enabled: () => Promise.resolve(true),
    });
    expect(await search.search('own')).toEqual([
      { faceId: 'other-1', similarity: 93.2 },
      // No similarity given: the threshold, the least it can be.
      { faceId: 'other-2', similarity: 80 },
    ]);
    expect(calls).toEqual([
      {
        action: 'SearchFaces',
        body: {
          CollectionId: 'faces',
          FaceId: 'own',
          FaceMatchThreshold: 80,
          MaxFaces: SEARCH_MAX_FACES,
        },
      },
    ]);
  });

  test('off while the threshold is not set: no call', async () => {
    const { client, calls } = fakeClient(() => ({}));
    const search = awsDuplicateSearch({
      client,
      threshold: () => Promise.resolve(null),
      enabled: () => Promise.resolve(true),
    });
    expect(await search.search('own')).toBeNull();
    expect(calls).toEqual([]);
  });

  test('P-1477 (GAP-MOD06-39): switched off, no call at all, whatever the threshold', async () => {
    const { client, calls } = fakeClient(() => ({ FaceMatches: [{ Face: { FaceId: 'other' } }] }));
    const thresholds: number[] = [];
    const search = awsDuplicateSearch({
      client,
      threshold: () => (thresholds.push(80), Promise.resolve(80)),
      enabled: () => Promise.resolve(false),
    });
    expect(await search.search('own')).toBeNull();
    expect(calls).toEqual([]);
    expect(thresholds).toEqual([]);
  });

  test('an AWS refusal throws, so the job retries it', async () => {
    const { client } = fakeClient(() => {
      throw new RekognitionError('SearchFaces', 503, 'ServiceUnavailableException');
    });
    const search = awsDuplicateSearch({
      client,
      threshold: () => Promise.resolve(80),
      enabled: () => Promise.resolve(true),
    });
    await expect(search.search('own')).rejects.toBeInstanceOf(RekognitionError);
  });
});
