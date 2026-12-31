import { describe, expect, test } from 'bun:test';
import { RekognitionError, type RekognitionClient } from '@1minitman/storage';
import {
  AWS_REKOGNITION_VENDOR,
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
  test("indexes the session's reference image and gives the FaceId, with no fingerprint", async () => {
    const { client, calls } = fakeClient((action) =>
      action === 'GetFaceLivenessSessionResults'
        ? { Status: 'SUCCEEDED', ReferenceImage: { Bytes: 'aW1hZ2U=' } }
        : { FaceRecords: [{ Face: { FaceId: 'face-1' } }] },
    );
    const fetched = await awsTemplateSource(client, 'production').fetchTemplate({
      vendor: AWS_REKOGNITION_VENDOR,
      vendorSessionId: 'session-1',
    });
    expect(new TextDecoder().decode(fetched.templateRef)).toBe('face-1');
    expect(fetched.dedupeFingerprint).toBeNull();
    expect(calls).toEqual([
      { action: 'GetFaceLivenessSessionResults', body: { SessionId: 'session-1' } },
      {
        action: 'IndexFaces',
        body: {
          CollectionId: 'faces',
          Image: { Bytes: 'aW1hZ2U=' },
          MaxFaces: 1,
          QualityFilter: 'AUTO',
          DetectionAttributes: [],
        },
      },
    ]);
    // No member id goes to AWS.
    expect(JSON.stringify(calls)).not.toContain('ExternalImageId');
  });

  test('a session that did not succeed, or has no image, stores nothing and throws', async () => {
    for (const results of [
      { Status: 'FAILED' },
      { Status: 'SUCCEEDED' },
      { Status: 'SUCCEEDED', ReferenceImage: {} },
    ]) {
      const { client, calls } = fakeClient(() => results);
      await expect(
        awsTemplateSource(client, 'production').fetchTemplate({
          vendor: AWS_REKOGNITION_VENDOR,
          vendorSessionId: 's',
        }),
      ).rejects.toBeInstanceOf(RekognitionError);
      expect(calls.map((call) => call.action)).toEqual(['GetFaceLivenessSessionResults']);
    }
  });

  test('no indexed face throws, so the session waits for a retry', async () => {
    const { client } = fakeClient((action) =>
      action === 'IndexFaces'
        ? { FaceRecords: [] }
        : { Status: 'SUCCEEDED', ReferenceImage: { Bytes: 'eA==' } },
    );
    await expect(
      awsTemplateSource(client, 'production').fetchTemplate({
        vendor: AWS_REKOGNITION_VENDOR,
        vendorSessionId: 's',
      }),
    ).rejects.toThrow(/no_face_indexed/);
  });

  test("another vendor's session keeps the placeholder's answer, with no AWS call", async () => {
    const { client, calls } = fakeClient(() => ({}));
    await expect(
      awsTemplateSource(client, 'production').fetchTemplate({
        vendor: 'placeholder',
        vendorSessionId: 's',
      }),
    ).rejects.toThrow(/GAP-MOD06-19/);
    const local = await awsTemplateSource(client, 'local').fetchTemplate({
      vendor: 'placeholder',
      vendorSessionId: 's',
    });
    expect(new TextDecoder().decode(local.templateRef)).toBe('placeholder:s');
    expect(calls).toEqual([]);
  });

  test('an AWS refusal is passed on (the job retries)', async () => {
    const { client } = fakeClient(() => {
      throw new RekognitionError('GetFaceLivenessSessionResults', 400, 'SessionNotFoundException');
    });
    await expect(
      awsTemplateSource(client, 'production').fetchTemplate({
        vendor: AWS_REKOGNITION_VENDOR,
        vendorSessionId: 's',
      }),
    ).rejects.toThrow(/SessionNotFoundException/);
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
