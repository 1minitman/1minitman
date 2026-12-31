import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  createFieldCipher,
  localMasterKeySource,
  type FieldCipher,
  type RekognitionClient,
} from '@1minitman/storage';
import {
  faceMatcherForMediaRun,
  faceTemplateDeleteForRun,
  keptFacesForRun,
  livenessTemplateSettingsForRun,
  livenessVendorForRun,
  mediaProvidersForRun,
} from '../jobs/face-vendor';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import {
  AWS_REKOGNITION_VENDOR,
  awsFaceMatcher,
  FACE_MATCH_THRESHOLD_KEY,
  faceMatcherForRun,
  readFaceId,
  readFaceMatchThreshold,
  rekognitionFromEnv,
} from './aws-face';
import { FACE_TEMPLATE_REF_COLUMN } from './liveness-template';

// P-1360 (TRX-1135) as app_worker: the member's FaceId is opened from `face_templates`, the face
// match mark is read from `remote_config` (seeded not set, migration 0361), and each run picks the
// AWS adapters only when the face collection and the key are set. No call leaves the test.

const keys = {
  AWS_REGION: 'eu-west-1',
  AWS_ACCESS_KEY_ID: 'AKIDSYNTHETIC',
  AWS_SECRET_ACCESS_KEY: 'synthetic-secret',
};

describe.skipIf(!databaseTestsReady || !migrationUrl)('AWS face adapters on PostgreSQL', () => {
  let worker: Database;
  let owner: Database;
  const members: string[] = [];
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
  );

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
    owner = createDatabase({ url: migrationUrl!, surface: 'worker', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.close();
    await owner.close();
  });

  const memberWithTemplate = async (
    vendor: string | null,
    faceId = 'face-1',
    withdrawn = false,
  ) => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`awsface-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    if (vendor) {
      const sealed = await cipher.encrypt(
        FACE_TEMPLATE_REF_COLUMN,
        id,
        new TextEncoder().encode(faceId),
      );
      await worker.sql`
        INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, deleted_at)
        VALUES (${id}, ${vendor}, ${Buffer.from(sealed)}, ${withdrawn ? worker.sql`now()` : null})`;
    }
    return id;
  };

  test("readFaceId opens the member's live AWS FaceId, and nothing else", async () => {
    const live = await memberWithTemplate(AWS_REKOGNITION_VENDOR, 'face-live');
    const placeholder = await memberWithTemplate('placeholder');
    const withdrawn = await memberWithTemplate(AWS_REKOGNITION_VENDOR, 'face-gone', true);
    const none = await memberWithTemplate(null);
    expect(await readFaceId(worker, cipher, live)).toBe('face-live');
    expect(await readFaceId(worker, cipher, placeholder)).toBeNull();
    expect(await readFaceId(worker, cipher, withdrawn)).toBeNull();
    expect(await readFaceId(worker, cipher, none)).toBeNull();
  });

  test('the face match mark is seeded not set, and read once the owner sets it', async () => {
    expect(await readFaceMatchThreshold(worker)).toBeNull();
    await withSharedTablesLock(async () => {
      await owner.sql`
        UPDATE remote_config SET value = '87.5'::jsonb WHERE key = ${FACE_MATCH_THRESHOLD_KEY}`;
      try {
        expect(await readFaceMatchThreshold(worker)).toBe(87.5);
      } finally {
        await owner.sql`
          UPDATE remote_config SET value = 'null'::jsonb WHERE key = ${FACE_MATCH_THRESHOLD_KEY}`;
      }
    }, workerUrl);
  });

  test("a match needs the member's own FaceId from the database", async () => {
    const member = await memberWithTemplate(AWS_REKOGNITION_VENDOR, 'face-own');
    const searched: unknown[] = [];
    const client: RekognitionClient = {
      region: 'eu-west-1',
      collectionId: 'faces',
      call: <T>(_action: string, body: object) => {
        searched.push(body);
        return Promise.resolve({
          FaceMatches: [{ Similarity: 95, Face: { FaceId: 'face-own' } }],
        } as T);
      },
    };
    const matcher = awsFaceMatcher({
      client,
      faceIdOf: (userId) => readFaceId(worker, cipher, userId),
      threshold: () => Promise.resolve(90),
    });
    const rendition = { name: 'review', mime: 'image/jpeg', bytes: new Uint8Array([1]) };
    expect(await matcher.compare({ userId: member, kind: 'photo', rendition })).toEqual({
      result: 'match',
      score: 95,
      faceCount: null,
    });
    const stranger = await memberWithTemplate(null);
    expect((await matcher.compare({ userId: stranger, kind: 'photo', rendition })).result).toBe(
      'manual_review',
    );
    expect(searched).toHaveLength(1);
  });

  test('each run uses the placeholders until the collection and the key are set', () => {
    const local = { APP_ENV: 'local' };
    expect(rekognitionFromEnv(worker, local)).toBeNull();
    // The key alone (it also serves KMS) does not turn the face check on.
    expect(rekognitionFromEnv(worker, { ...local, ...keys })).toBeNull();
    expect(livenessVendorForRun(worker, local).name).toBe('placeholder');
    // P-1363: erasure's kept-face deletion follows the same switch.
    expect(keptFacesForRun(worker, local).vendor.name).toBe('placeholder');
    expect(faceTemplateDeleteForRun(worker, local).vendor.name).toBe('placeholder');
    expect(livenessTemplateSettingsForRun(worker, local).source.name).toBe('placeholder');
    const fallback = mediaProvidersForRun(worker, local).faceMatcher;
    expect(faceMatcherForRun(worker, () => fallback, local)).toBe(fallback);

    const aws = { ...local, ...keys, AWS_REKOGNITION_COLLECTION_ID: 'faces' };
    const client = rekognitionFromEnv(worker, aws);
    expect(client?.collectionId).toBe('faces');
    expect(client?.region).toBe('eu-west-1');
    expect(livenessVendorForRun(worker, aws).name).toBe(AWS_REKOGNITION_VENDOR);
    expect(keptFacesForRun(worker, aws).vendor.name).toBe(AWS_REKOGNITION_VENDOR);
    expect(faceTemplateDeleteForRun(worker, aws).vendor.name).toBe(AWS_REKOGNITION_VENDOR);
    expect(livenessTemplateSettingsForRun(worker, aws).source.name).toBe(AWS_REKOGNITION_VENDOR);
    expect(faceMatcherForRun(worker, () => fallback, aws)).not.toBe(fallback);
  });

  test('with the AWS matcher and no mark set, a photo goes to a person with no call', async () => {
    const aws = { APP_ENV: 'local', ...keys, AWS_REKOGNITION_COLLECTION_ID: 'faces' };
    const member = await memberWithTemplate(AWS_REKOGNITION_VENDOR);
    const matcher = faceMatcherForMediaRun(worker, aws);
    const rendition = { name: 'review', mime: 'image/jpeg', bytes: new Uint8Array([1]) };
    expect(await matcher.compare({ userId: member, kind: 'photo', rendition })).toEqual({
      result: 'manual_review',
      score: null,
      faceCount: null,
    });
  });

  test('production refuses a collection without the region and a complete key', () => {
    const partial = {
      APP_ENV: 'production',
      AWS_REKOGNITION_COLLECTION_ID: 'faces',
      AWS_ACCESS_KEY_ID: 'AKID',
    };
    expect(() => livenessVendorForRun(worker, partial)).toThrow(/incomplete_settings/);
    expect(() => faceTemplateDeleteForRun(worker, partial)).toThrow(/incomplete_settings/);
    // Elsewhere a partial setting reads as unset.
    expect(livenessVendorForRun(worker, { ...partial, APP_ENV: 'staging' }).name).toBe(
      'placeholder',
    );
  });
});
