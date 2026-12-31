import { holdFixture } from '../platform/test-holds';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import { LIVENESS_FACE_REF_COLUMN } from '../verification/aws-face';
import type { LivenessVendorDeletion } from '../verification/liveness-vendor';
import {
  createLivenessPurge,
  LIVENESS_PURGE_BATCH,
  LIVENESS_VIDEO_MAX_DAYS,
  livenessVendorFromProcess,
  purgeLivenessVideos,
} from './liveness-purge';

// liveness.purge as app_worker (MOD-06-WRK-02, P-0419; plan §4.2; TRX-231): proven by
// `video_deleted_at`. Every run is limited to this file's own members (`onlyUsers`); their
// sessions, applications and purchases are removed after, then the members.
describe.skipIf(!databaseTestsReady)('liveness.purge', () => {
  let worker: Database;
  const members: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await worker.sql`DELETE FROM liveness_sessions WHERE user_id = ANY(${members}::uuid[])`;
      await worker.sql`DELETE FROM badge_applications WHERE user_id = ANY(${members}::uuid[])`;
      await worker.sql`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`lvp-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    return id;
  };
  /** An application in `status` (paid when submitted), or a draft. */
  const application = async (
    userId: string,
    status: 'draft' | 'in_review' | 'approved' | 'not_approved' | 'withdrawn',
  ) => {
    const submitted = status !== 'draft';
    const decided = status === 'approved' || status === 'not_approved';
    const [row] = await worker.sql<{ id: string }[]>`
      WITH paid AS (
        INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                  idempotency_key, kind, status, amount_usd_cents, payment_method,
                                  environment)
        SELECT ${userId}, p.product_id, p.id, p.provider, ${`tx-${crypto.randomUUID()}`},
               ${`idem-${crypto.randomUUID()}`}, 'purchase', 'succeeded', p.amount_usd_cents,
               'store', 'sandbox'
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = 'black_badge' AND p.provider = 'google_play'
         ORDER BY p.version DESC LIMIT 1
        RETURNING id)
      INSERT INTO badge_applications (user_id, status, submitted_at, payment_transaction_id,
                                      decided_at, decision_reason_code, member_message_key)
      SELECT ${userId}, ${status}::badge_status_t, ${submitted ? worker.sql`now()` : null},
             ${submitted ? worker.sql`paid.id` : null}, ${decided ? worker.sql`now()` : null},
             ${status === 'not_approved' ? 'identity' : null},
             ${status === 'not_approved' ? 'badge.not_approved.identity' : null}
        FROM paid
      RETURNING id::text AS id`;
    return row!.id;
  };
  const session = async (userId: string, applicationId: string | null, daysAgo = 0) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status,
                                     badge_application_id, created_at)
      VALUES (${userId}, 'aws_rekognition', ${`vs-${crypto.randomUUID()}`}, 1, 'pass',
              ${applicationId}, now() - make_interval(days => ${daysAgo}))
      RETURNING id::text AS id`;
    return row!.id;
  };
  const deletedAt = async (id: string) => {
    const [row] = await worker.sql<{ deleted: boolean }[]>`
      SELECT video_deleted_at IS NOT NULL AS deleted FROM liveness_sessions WHERE id = ${id}`;
    return row!.deleted;
  };
  const recordingVendor = (fail: Set<string> = new Set()) => {
    const calls: string[] = [];
    const vendor: LivenessVendorDeletion = {
      name: 'recording',
      deleteTemplate: () => Promise.resolve(),
      deleteSessionVideo: ({ vendorSessionId }) => {
        calls.push(vendorSessionId);
        return fail.has(vendorSessionId)
          ? Promise.reject(new Error('vendor down'))
          : Promise.resolve();
      },
    };
    return { vendor, calls };
  };

  test('decided applications’ videos go, and any video past 30 days; open ones stay', async () => {
    const user = await member();
    const approved = await session(user, await application(user, 'approved'));
    const refused = await session(user, await application(await member(), 'not_approved'));
    const withdrawn = await session(user, await application(await member(), 'withdrawn'));
    const old = await session(user, null, LIVENESS_VIDEO_MAX_DAYS + 1);
    const openOld = await session(user, await application(await member(), 'in_review'), 31);
    const open = await session(user, await application(await member(), 'in_review'));
    const fresh = await session(user, null, LIVENESS_VIDEO_MAX_DAYS - 1);
    const { vendor, calls } = recordingVendor();
    const outcome = await purgeLivenessVideos(worker, vendor, recordingLogger(), {
      onlyUsers: [user],
    });
    expect(outcome).toEqual({ deleted: 5, failed: 0, stopped: null });
    expect(calls).toHaveLength(5);
    for (const id of [approved, refused, withdrawn, old, openOld])
      expect(await deletedAt(id)).toBe(true);
    for (const id of [open, fresh]) expect(await deletedAt(id)).toBe(false);
    // Idempotent: a second run calls the vendor for nothing.
    const again = recordingVendor();
    expect(
      (await purgeLivenessVideos(worker, again.vendor, recordingLogger(), { onlyUsers: [user] }))
        .deleted,
    ).toBe(0);
    expect(again.calls).toEqual([]);
  });

  test('P-1058: a member under a legal hold keeps their videos; another member’s go', async () => {
    const holds = holdFixture();
    try {
      const held = await member();
      const free = await member();
      await holds.hold('user', held);
      const kept = await session(held, null, LIVENESS_VIDEO_MAX_DAYS + 1);
      const gone = await session(free, null, LIVENESS_VIDEO_MAX_DAYS + 1);
      const { vendor, calls } = recordingVendor();
      const outcome = await purgeLivenessVideos(worker, vendor, recordingLogger(), {
        onlyUsers: [held, free],
      });
      expect(outcome).toEqual({ deleted: 1, failed: 0, stopped: null });
      expect(calls).toHaveLength(1);
      expect(await deletedAt(kept)).toBe(false);
      expect(await deletedAt(gone)).toBe(true);
    } finally {
      await holds.cleanup();
    }
  });

  test('a vendor failure is logged and retried next run; the rest still go', async () => {
    const user = await member();
    const app = await application(user, 'approved');
    const bad = await session(user, app);
    const good = await session(user, app);
    const [badRow] = await worker.sql<{ vs: string }[]>`
      SELECT vendor_session_id AS vs FROM liveness_sessions WHERE id = ${bad}`;
    const logger = recordingLogger();
    const outcome = await purgeLivenessVideos(
      worker,
      recordingVendor(new Set([badRow!.vs])).vendor,
      logger,
      { onlyUsers: [user] },
    );
    expect(outcome).toEqual({ deleted: 1, failed: 1, stopped: null });
    expect(await deletedAt(bad)).toBe(false);
    expect(await deletedAt(good)).toBe(true);
    expect(logger.lines).toContainEqual({
      level: 'warn',
      message: 'liveness video deletion failed',
      fields: { session_id: bad, error: 'Error' },
    });
    expect(
      (
        await purgeLivenessVideos(worker, recordingVendor().vendor, recordingLogger(), {
          onlyUsers: [user],
        })
      ).deleted,
    ).toBe(1);
  });

  // P-1086 (TRX-862; P-1082 #12): the stuck rule, with jobs.stuck_item_hours at its seeded 24.
  test('a video still not deleted 24 hours after it became due alerts once by session id; one due more recently, one not due and one deleted never do; each is still tried', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const user = await member();
      const aged = await session(user, null, LIVENESS_VIDEO_MAX_DAYS + 2);
      const decidedApp = await application(await member(), 'approved');
      await worker.sql`UPDATE badge_applications SET decided_at = now() - interval '25 hours'
                        WHERE id = ${decidedApp}`;
      const decidedLong = await session(user, decidedApp);
      const decidedNow = await session(user, await application(await member(), 'approved'));
      const notDue = await session(user, await application(await member(), 'in_review'), 10);
      const deleted = await session(user, null, LIVENESS_VIDEO_MAX_DAYS + 2);
      const failing = [aged, decidedLong, decidedNow];
      const refs = await worker.sql<{ ref: string }[]>`
        SELECT vendor_session_id AS ref FROM liveness_sessions WHERE id = ANY(${failing}::uuid[])`;
      const { vendor, calls } = recordingVendor(new Set(refs.map((r) => r.ref)));
      const options = { onlyUsers: [user], notifier: postgresFailureNotifier(worker) };
      for (let n = 0; n < 2; n += 1) {
        expect((await purgeLivenessVideos(worker, vendor, recordingLogger(), options)).failed).toBe(
          3,
        );
      }
      expect(calls).toHaveLength(7);
      const ids = [aged, decidedLong, decidedNow, notDue, deleted];
      const alerts = await Promise.all(ids.map((id) => watcher.jobFailed('liveness.purge', id)));
      expect(alerts).toEqual([1, 1, 0, 0, 0]);
    } finally {
      await watcher.remove();
    }
  });

  test('more than one page; a stopping worker ends the run; the job logs its outcome', async () => {
    const user = await member();
    const ids: string[] = [];
    for (let i = 0; i < LIVENESS_PURGE_BATCH + 1; i += 1) ids.push(await session(user, null, 40));
    const aborted = new AbortController();
    aborted.abort();
    expect(
      (
        await purgeLivenessVideos(worker, recordingVendor().vendor, recordingLogger(), {
          signal: aborted.signal,
          onlyUsers: [user],
        })
      ).stopped,
    ).toBe('aborted');
    expect(
      (
        await purgeLivenessVideos(worker, recordingVendor().vendor, recordingLogger(), {
          onlyUsers: [user],
        })
      ).deleted,
    ).toBe(LIVENESS_PURGE_BATCH + 1);
    // Stopped at once: an unscoped run in the shared database must touch no one else's rows.
    const job = createLivenessPurge({ vendor: () => recordingVendor(new Set()).vendor });
    expect(job.name).toBe('liveness.purge');
    const logger = recordingLogger();
    // P-1336: stopped before any video, so the rule's count is 0.
    expect(await job.handle({}, { database: worker, logger, signal: aborted.signal })).toEqual({
      rows_affected: { liveness_media: 0 },
    });
    expect(logger.lines.at(-1)?.message).toBe('liveness.purge finished');
    expect(livenessVendorFromProcess().name).toBe('placeholder');
  });
  test('P-1362: a FaceId never moved into a template is deleted at AWS with the video, then cleared', async () => {
    const cipher = createFieldCipher(
      localMasterKeySource(crypto.getRandomValues(new Uint8Array(32))),
    );
    const user = await member();
    const kept = await session(user, null, LIVENESS_VIDEO_MAX_DAYS + 1);
    const sealed = await cipher.encrypt(
      LIVENESS_FACE_REF_COLUMN,
      kept,
      new TextEncoder().encode('face-unmoved'),
    );
    await worker.sql`UPDATE liveness_sessions SET vendor_face_ref_enc = ${Buffer.from(sealed)}
                      WHERE id = ${kept}`;
    const faces: string[] = [];
    const vendor: LivenessVendorDeletion = {
      name: 'recording',
      deleteTemplate: ({ templateRef }) => (
        faces.push(new TextDecoder().decode(templateRef)),
        Promise.resolve()
      ),
      deleteSessionVideo: () => Promise.resolve(),
    };
    const refOf = async () =>
      (
        await worker.sql<{ ref: Uint8Array | null }[]>`
          SELECT vendor_face_ref_enc AS ref FROM liveness_sessions WHERE id = ${kept}`
      )[0]!.ref;
    // Without the field key the FaceId cannot be opened: nothing is deleted, the row waits.
    expect(
      await purgeLivenessVideos(worker, vendor, recordingLogger(), { onlyUsers: [user] }),
    ).toMatchObject({ deleted: 0, failed: 1 });
    expect(await deletedAt(kept)).toBe(false);
    expect(await refOf()).not.toBeNull();
    expect(
      await purgeLivenessVideos(worker, vendor, recordingLogger(), { onlyUsers: [user], cipher }),
    ).toMatchObject({ deleted: 1, failed: 0 });
    expect(faces).toEqual(['face-unmoved']);
    expect(await deletedAt(kept)).toBe(true);
    expect(await refOf()).toBeNull();
  });
});
