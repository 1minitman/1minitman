import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { createLivenessTemplate, TEMPLATE_DUE } from '../jobs/liveness-template';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { LivenessVendorDeletion } from './liveness-vendor';
import { alertFacesNotKept, pollLivenessTemplates, sweepOrphanFaces } from './poller';
import { AWS_REKOGNITION_VENDOR, awsTemplateSource, LIVENESS_FACE_REF_COLUMN } from './aws-face';
import { FACE_TEMPLATE_REF_COLUMN, FaceNotKeptError } from './liveness-template';

// P-1362 (TRX-1137; migration 0364) as app_worker: the member API keeps a passed AWS check's FaceId
// sealed on its session (AWS keeps the image three minutes); liveness.template moves it into
// face_templates and clears it; a passed AWS session without one goes to a person, is never due
// again, and raises one job.failed. No call leaves the test.

describe.skipIf(!databaseTestsReady)('the kept FaceId of a passed AWS face check (P-1362)', () => {
  let worker: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(
    localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
  );

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    // `consent_records` is append-only, so a member with a consent row stays (synthetic, run-tagged).
    await worker.db.execute(sql`
      DELETE FROM users u WHERE u.email LIKE ${`faceref.${run}.%`}
         AND NOT EXISTS (SELECT 1 FROM consent_records c WHERE c.user_id = u.id)`);
    await worker.close();
  });

  let n = 0;
  /** A consenting member and one AWS session passed a minute ago, its FaceId sealed if given. */
  const passedAws = async (faceId: string | null, sealed?: Uint8Array) => {
    n += 1;
    const [user] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`faceref.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'NG')
      RETURNING id::text AS id`);
    const memberId = user!.id;
    await worker.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${memberId}::uuid, 'biometric', 'granted', '1.0', 'B3', now() - interval '1 hour')`);
    const vendorSessionId = `aws-${run}-${n}`;
    const [session] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at)
      VALUES (${memberId}::uuid, ${AWS_REKOGNITION_VENDOR}, ${vendorSessionId}, 1, 'pass',
              now() - interval '1 minute')
      RETURNING id::text AS id`);
    const sessionId = session!.id;
    const ref =
      sealed ??
      (faceId
        ? await cipher.encrypt(
            LIVENESS_FACE_REF_COLUMN,
            sessionId,
            new TextEncoder().encode(faceId),
          )
        : null);
    if (ref) {
      await worker.db.execute(sql`
        UPDATE liveness_sessions SET vendor_face_ref_enc = ${Buffer.from(ref)}
         WHERE id = ${sessionId}::uuid`);
    }
    return { memberId, sessionId, vendorSessionId };
  };
  const source = () => awsTemplateSource({ database: worker, cipher, appEnv: 'production' });
  const runJob = (sessionId: string) =>
    createLivenessTemplate({
      settings: () => ({ cipher, source: source() }),
      storage: () => ({ ok: false, missing: ['R2_ENDPOINT'] }),
      faceMatcher: () => ({
        compare: () => Promise.resolve({ result: 'match', score: null, faceCount: null }),
      }),
    }).handle({ session_id: sessionId }, { database: worker, logger: recordingLogger() });
  const sessionRow = async (sessionId: string) => {
    const [row] = await worker.db.execute<{
      ref: Uint8Array | null;
      failed: boolean;
      manual: boolean;
      due: boolean;
    }>(sql`
      SELECT vendor_face_ref_enc AS ref, face_index_failed_at IS NOT NULL AS failed,
             sent_to_manual_review AS manual,
             EXISTS (SELECT 1 FROM liveness_sessions ls WHERE ls.id = s.id AND ${TEMPLATE_DUE}) AS due
        FROM liveness_sessions s WHERE s.id = ${sessionId}::uuid`);
    return row!;
  };

  test("the template source opens the session's kept FaceId, and nothing else", async () => {
    const kept = await passedAws('face-kept');
    const fetched = await source().fetchTemplate({
      vendor: AWS_REKOGNITION_VENDOR,
      vendorSessionId: kept.vendorSessionId,
    });
    expect(new TextDecoder().decode(fetched.templateRef)).toBe('face-kept');
    expect(fetched.dedupeFingerprint).toBeNull();

    const none = await passedAws(null);
    const missing = await source()
      .fetchTemplate({ vendor: AWS_REKOGNITION_VENDOR, vendorSessionId: none.vendorSessionId })
      .catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(FaceNotKeptError);
    expect((missing as FaceNotKeptError).reason).toBe('no_face_ref');

    const garbled = await passedAws(null, new Uint8Array([1, 2, 3]));
    const unreadable = await source()
      .fetchTemplate({ vendor: AWS_REKOGNITION_VENDOR, vendorSessionId: garbled.vendorSessionId })
      .catch((error: unknown) => error);
    expect((unreadable as FaceNotKeptError).reason).toBe('face_ref_unreadable');
  });

  test('liveness.template moves the FaceId into face_templates and clears the session', async () => {
    const { memberId, sessionId } = await passedAws('face-moved');
    expect((await sessionRow(sessionId)).due).toBe(true);
    await runJob(sessionId);
    const [template] = await worker.db.execute<{ vendor: string; sealed: Uint8Array }>(sql`
      SELECT vendor, vendor_template_ref_enc AS sealed FROM face_templates
       WHERE user_id = ${memberId}::uuid`);
    expect(template!.vendor).toBe(AWS_REKOGNITION_VENDOR);
    const opened = await cipher.decrypt(FACE_TEMPLATE_REF_COLUMN, memberId, template!.sealed);
    expect(new TextDecoder().decode(opened)).toBe('face-moved');
    expect(await sessionRow(sessionId)).toMatchObject({
      ref: null,
      failed: false,
      manual: false,
      due: false,
    });
  });

  test('a passed AWS session with no kept FaceId goes to a person, never due again, one alert', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const { memberId, sessionId } = await passedAws(null);
      await runJob(sessionId);
      expect(await sessionRow(sessionId)).toMatchObject({
        ref: null,
        failed: true,
        manual: true,
        due: false,
      });
      const [template] = await worker.db.execute(sql`
        SELECT 1 FROM face_templates WHERE user_id = ${memberId}::uuid`);
      expect(template).toBeUndefined();
      // The poller's alert: one job.failed for the session, however often it runs.
      const notifier = postgresFailureNotifier(worker);
      await alertFacesNotKept(worker, notifier, 500);
      await alertFacesNotKept(worker, notifier, 500);
      expect(await watcher.jobFailed('liveness.template', sessionId)).toBe(1);
    } finally {
      await watcher.remove();
    }
  });

  test('a failure the member API stamped raises one alert too', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const { sessionId } = await passedAws(null);
      await worker.db.execute(sql`
        UPDATE liveness_sessions SET face_index_failed_at = now(), sent_to_manual_review = true
         WHERE id = ${sessionId}::uuid`);
      expect((await sessionRow(sessionId)).due).toBe(false);
      await alertFacesNotKept(worker, postgresFailureNotifier(worker), 500);
      expect(await watcher.jobFailed('liveness.template', sessionId)).toBe(1);
    } finally {
      await watcher.remove();
    }
  });
  test('an orphan FaceId is deleted at AWS by the poller and cleared; while AWS refuses, one alert', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const { sessionId } = await passedAws(null);
      await worker.db.execute(sql`
        UPDATE liveness_sessions SET orphan_face_id = 'face-orphan' WHERE id = ${sessionId}::uuid`);
      const orphanOf = async () =>
        (
          await worker.sql<{ face: string | null }[]>`
            SELECT orphan_face_id AS face FROM liveness_sessions WHERE id = ${sessionId}::uuid`
        )[0]!.face;
      const notifier = postgresFailureNotifier(worker);
      const refusing: LivenessVendorDeletion = {
        name: 'refusing',
        deleteTemplate: () => Promise.reject(new Error('vendor down')),
        deleteSessionVideo: () => Promise.resolve(),
      };
      await sweepOrphanFaces(worker, refusing, notifier, 500);
      await sweepOrphanFaces(worker, refusing, notifier, 500);
      expect(await orphanOf()).toBe('face-orphan');
      expect(await watcher.jobFailed('liveness.template', `orphan:${sessionId}`)).toBe(1);

      const deleted: string[] = [];
      const queue = {
        upsert: () => Promise.resolve({ jobs: ['job'], updated: 0, inserted: 1 }),
      };
      // Through the poller's pass, as the worker runs it.
      const swept = await pollLivenessTemplates({
        database: worker,
        queue: queue as never,
        batchSize: 500,
        notifier,
        vendor: () => ({
          name: 'recording',
          deleteTemplate: ({ templateRef }) => (
            deleted.push(new TextDecoder().decode(templateRef)),
            Promise.resolve()
          ),
          deleteSessionVideo: () => Promise.resolve(),
        }),
      });
      expect(swept.orphans).toBeGreaterThanOrEqual(1);
      expect(deleted).toContain('face-orphan');
      expect(await orphanOf()).toBeNull();
    } finally {
      await watcher.remove();
    }
  });
});
