import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import type { LivenessVendor } from './application/liveness-ports';
import { createLivenessStep, type LivenessStep } from './application/liveness-step';
import {
  ensureDraft,
  mainPhotoAccepted,
  markStepDone,
  readApplicationView,
} from './infrastructure/application-store';
import { postgresLivenessStore } from './infrastructure/liveness-store';
import { postgresVerificationStore } from './infrastructure/verification-store';
import { createLogger } from '../../platform/logger';
import { createMemberSetupModule } from '../member-identity/signup-module';

// MOD-06-API-04 (P-0414) on PostgreSQL with MOD-06-API-02's tracking: the gates, three tries per
// application then manual review, the result recorded once and `face_check` marked on a pass.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('the face check on PostgreSQL (MOD-06-API-04)', () => {
  let database: Database;
  let admin: Database;
  const members: string[] = [];
  let verdict: 'pass' | 'fail' | 'review' | 'pending' = 'pass';
  const vendor: LivenessVendor = {
    name: 'test',
    createSession: () =>
      Promise.resolve({ vendorSessionId: `${run}-${crypto.randomUUID()}`, client: { token: 't' } }),
    fetchResult: () => Promise.resolve({ result: verdict, confidence: 0.9 }),
  };
  let step: LivenessStep;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    step = createLivenessStep({
      store: postgresLivenessStore(database),
      vendor,
      tracking: { ensureDraft, markStepDone, readApplicationView, mainPhotoAccepted },
    });
  });
  afterAll(async () => {
    // A member with a consent row stays (consent_records is append-only); synthetic, run-tagged.
    if (members.length > 0) {
      await withSharedTablesLock(
        () =>
          admin.db.execute(sql`
            DELETE FROM users u WHERE u.id IN ${members}
               AND NOT EXISTS (SELECT 1 FROM consent_records c WHERE c.user_id = u.id)`),
        adminUrl!,
      );
    }
    await database.close();
    await admin.close();
  });

  let n = 0;
  const newMember = async (options: { consent?: boolean; photo?: boolean } = {}) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`liveness.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'NG')
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, ${`Fc${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    if (options.consent !== false) {
      await admin.db.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}::uuid, 'biometric', 'granted', '1.0', 'B3')`);
    }
    if (options.photo !== false) {
      const [asset] = await admin.db.execute<{ id: string }>(sql`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match, moderation_status)
        VALUES (${id}::uuid, 'photo', ${`u/${id}/${crypto.randomUUID()}`}, 'image/jpeg', 3, 'active', 'not_required', 'approved')
        RETURNING id::text AS id`);
      await admin.db.execute(sql`
        INSERT INTO profile_media (user_id, media_id, kind, position, is_main)
        VALUES (${id}::uuid, ${asset!.id}::uuid, 'photo', 1, true)`);
    }
    return id;
  };
  const problemOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ProblemError) return error;
      throw error;
    }
    throw new Error('expected a problem');
  };
  const context = { trigger_surface: 'like' as const };

  test('a pass opens the draft, records the session and the check, and marks face_check', async () => {
    verdict = 'pass';
    const id = await newMember();
    const opened = await step.startSession(id, { badgeContext: context });
    expect(opened.tries_left).toBe(2);
    const done = await step.result(id, { sessionId: opened.session_id });
    expect(done).toMatchObject({ result: 'pass', tries_left: 2 });
    expect((done.application as { steps_done: string[] }).steps_done).toContain('face_check');
    const [session] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT status::text AS status, attempt_no, completed_at IS NOT NULL AS completed,
             badge_application_id IS NOT NULL AS linked
        FROM liveness_sessions WHERE vendor_session_id = ${opened.session_id}`);
    expect(session).toEqual({ status: 'pass', attempt_no: 1, completed: true, linked: true });
    const records = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT kind::text AS kind, result::text AS result, score::float AS score, vendor_ref
        FROM verification_records WHERE user_id = ${id}::uuid`);
    expect([...records]).toEqual([
      { kind: 'liveness', result: 'pass', score: 0.9, vendor_ref: opened.session_id },
    ]);
    // Safe to repeat: no second record.
    await step.result(id, { sessionId: opened.session_id });
    const [count] = await admin.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM verification_records WHERE user_id = ${id}::uuid`,
    );
    expect(count!.n).toBe(1);
  });

  test('P-1362: a pass keeps its FaceId sealed; a face that cannot be kept turns it into a review', async () => {
    let face: { faceId: string | null } = { faceId: 'face-1' };
    const discarded: string[] = [];
    const indexing = createLivenessStep({
      store: postgresLivenessStore(database),
      vendor: {
        ...vendor,
        fetchResult: () =>
          Promise.resolve({
            result: 'pass' as const,
            confidence: 0.9,
            indexFace: () => Promise.resolve(face.faceId),
          }),
        discardFace: (faceId) => (discarded.push(faceId), Promise.resolve()),
      },
      tracking: { ensureDraft, markStepDone, readApplicationView, mainPhotoAccepted },
      sealFace: (sessionId, faceId) =>
        Promise.resolve(new TextEncoder().encode(`sealed:${sessionId}:${faceId}`)),
    });
    const sessionOf = async (vendorSessionId: string) => {
      const [row] = await admin.db.execute<Record<string, unknown>>(sql`
        SELECT status::text AS status, sent_to_manual_review AS manual,
               face_index_failed_at IS NOT NULL AS failed
          FROM liveness_sessions WHERE vendor_session_id = ${vendorSessionId}`);
      return row;
    };
    const kept = await newMember();
    const first = await indexing.startSession(kept, { badgeContext: context });
    expect((await indexing.result(kept, { sessionId: first.session_id })).result).toBe('pass');
    expect(await sessionOf(first.session_id)).toEqual({
      status: 'pass',
      manual: false,
      failed: false,
    });

    face = { faceId: null };
    const lost = await newMember();
    const second = await indexing.startSession(lost, { badgeContext: context });
    expect((await indexing.result(lost, { sessionId: second.session_id })).result).toBe('review');
    expect(await sessionOf(second.session_id)).toEqual({
      status: 'review',
      manual: true,
      failed: true,
    });
    expect(discarded).toEqual([]);

    // Path 3 on PostgreSQL: a live claim held by another request means no index, a retry.
    face = { faceId: 'face-3' };
    const racing = await newMember();
    const third = await indexing.startSession(racing, { badgeContext: context });
    const [row] = await admin.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM liveness_sessions WHERE vendor_session_id = ${third.session_id}`);
    expect(
      await postgresLivenessStore(database).inTransaction(racing, (tx) => tx.claimFace(row!.id)),
    ).toBe(true);
    const refused = await indexing
      .result(racing, { sessionId: third.session_id })
      .catch((error: unknown) => error);
    expect((refused as ProblemError).code).toBe('illegal_state');
    expect((await sessionOf(third.session_id))?.status).toBe('pending');
    expect(discarded).toEqual([]);
  });

  test('three tries per application, then locked; manual review once, after the last', async () => {
    verdict = 'fail';
    const id = await newMember();
    for (let i = 0; i < 3; i += 1) {
      const opened = await step.startSession(id, { badgeContext: context });
      await step.result(id, { sessionId: opened.session_id });
    }
    expect((await problemOf(step.startSession(id, {}))).code).toBe('locked');
    const review = await step.result(id, { manualReview: true });
    expect(review).toMatchObject({ result: 'review', tries_left: 0 });
    const [latest] = await admin.db.execute<{ manual: boolean; attempt: number }>(sql`
      SELECT sent_to_manual_review AS manual, attempt_no AS attempt FROM liveness_sessions
       WHERE user_id = ${id}::uuid ORDER BY attempt_no DESC LIMIT 1`);
    expect(latest).toEqual({ manual: true, attempt: 3 });
    const [records] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM verification_records WHERE user_id = ${id}::uuid AND kind = 'manual_review'`);
    expect(records!.n).toBe(1);
  });

  test('P-1492 (GAP-MOD06-40): agreeing to the biometric notice in effect through POST /v1/consents opens the face check; a stale notice does not; a withdrawal closes it', async () => {
    verdict = 'pass';
    // The notice the seed put in place (seed-legal-drafts; draft outside production).
    const [notice] = await admin.db.execute<{ id: string; version: string }>(sql`
      SELECT id::text AS id, version FROM legal_documents
       WHERE kind = 'biometric_notice' AND locale = 'en' AND status = 'draft'
       ORDER BY created_at DESC, id DESC LIMIT 1`);
    expect(notice).toBeDefined();
    const setup = createMemberSetupModule({
      database,
      logger: createLogger('error'),
      appEnv: 'local',
    });
    const member = await newMember({ consent: false });
    expect((await problemOf(step.startSession(member, {}))).code).toBe('consent_missing');
    const agreed = await setup.recordConsent(
      { memberId: member },
      {
        kind: 'biometric',
        action: 'granted',
        documentId: notice!.id,
        screenCode: 'B5',
        textHash: null,
        ip: null,
        userAgent: null,
      },
    );
    expect(agreed).toMatchObject({ kind: 'biometric', version: notice!.version });
    const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT action::text AS action, document_id::text AS document_id, version, screen_code
        FROM consent_records WHERE user_id = ${member}::uuid AND kind = 'biometric'`);
    expect(row).toEqual({
      action: 'granted',
      document_id: notice!.id,
      version: notice!.version,
      screen_code: 'B5',
    });
    const opened = await step.startSession(member, {});
    expect(opened.session_id).toBeString();

    // A newer notice takes effect (the newest draft outside production): the one agreed above is
    // now stale, and agreeing to it is refused, nothing recorded, the check stays closed. A notice
    // named with a version other than its own is refused the same way.
    const stale = await newMember({ consent: false });
    const [newer] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md, status)
      VALUES ('biometric_notice', ${`99.${Math.floor(Math.random() * 1_000_000)}`}, 'en', 'Newer notice',
              'Short', 'Body', 'draft')
      RETURNING id::text AS id`);
    try {
      const agree = (documentId: string, version?: string) =>
        setup.recordConsent(
          { memberId: stale },
          {
            kind: 'biometric',
            action: 'granted',
            documentId,
            ...(version === undefined ? {} : { version }),
            screenCode: 'B3',
            textHash: null,
            ip: null,
            userAgent: null,
          },
        );
      expect((await problemOf(agree(notice!.id))).code).toBe('version_not_current');
      expect((await problemOf(agree(newer!.id, notice!.version))).code).toBe('version_not_current');
      const [count] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM consent_records WHERE user_id = ${stale}::uuid`);
      expect(count!.n).toBe(0);
      expect((await problemOf(step.startSession(stale, {}))).code).toBe('consent_missing');
    } finally {
      await admin.db.execute(sql`DELETE FROM legal_documents WHERE id = ${newer!.id}::uuid`);
    }

    // The existing withdrawal (PM4) ends it: the face check is closed again.
    await postgresVerificationStore(database).withdrawFace(member);
    expect((await problemOf(step.startSession(member, {}))).code).toBe('consent_missing');
  });

  test('no consent, no accepted main photo, another member’s session', async () => {
    verdict = 'pass';
    expect((await problemOf(step.startSession(await newMember({ consent: false }), {}))).code).toBe(
      'consent_missing',
    );
    expect((await problemOf(step.startSession(await newMember({ photo: false }), {}))).code).toBe(
      'main_photo_required',
    );
    const owner = await newMember();
    const opened = await step.startSession(owner, { badgeContext: context });
    const other = await newMember();
    expect((await problemOf(step.result(other, { sessionId: opened.session_id }))).code).toBe(
      'not_found',
    );
    const withdrawn = await newMember();
    await admin.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${withdrawn}::uuid, 'biometric', 'withdrawn', '1.0', 'PM4', now() + interval '1 second')`);
    expect((await problemOf(step.startSession(withdrawn, {}))).code).toBe('consent_missing');
  });

  test('rule 7: the biometric consent the face check relies on carries its document version and time; one without a version is never recorded', async () => {
    verdict = 'pass';
    const id = await newMember();
    const [consent] = await admin.db.execute<{ version: string; at: string | null }>(sql`
      SELECT version, created_at::text AS at FROM consent_records
       WHERE user_id = ${id}::uuid AND kind = 'biometric' ORDER BY created_at DESC LIMIT 1`);
    expect(consent?.version).toBe('1.0');
    expect(consent?.at).not.toBeNull();
    expect((await step.startSession(id, { badgeContext: context })).session_id).toBeString();
    const bare = await newMember({ consent: false });
    const code = await admin.db
      .execute(
        sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${bare}::uuid, 'biometric', 'granted', NULL, 'B3')`,
      )
      .then(
        () => 'written',
        (error: unknown) => {
          for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
            const c = (e as { code?: unknown }).code;
            if (typeof c === 'string') return c;
          }
          return 'unknown';
        },
      );
    expect(code).toBe('23502');
    expect((await problemOf(step.startSession(bare, {}))).code).toBe('consent_missing');
  });
});
