import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { createRetentionPurge } from '../jobs/retention-purge';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  appealEvidenceRetentionPart,
  purgeAppealEvidence,
  type AppealEvidenceOptions,
} from './appeal-evidence';
import { REPORT_EVIDENCE_MONTHS_KEY } from './report-evidence';

// The appeal-evidence part of retention.purge on PostgreSQL, as app_worker (P-0655, TRX-436;
// 1MM-DB-06: appeal_evidence 12 months after resolution, deleted unless on legal hold). Fixtures
// are written by the owner login; every run is limited to this file's own appeals
// (`onlyAppealIds`; the suites share a database); the months key is set only through
// withRemoteConfigForTest; members are removed under the shared lock.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'retention.purge appeal-evidence part',
  () => {
    let worker: Database;
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    // P-1063: the frozen copies' bucket.
    const s3 = startLocalS3();
    const originals = {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'media-originals',
    };
    const run = crypto.randomUUID().slice(0, 8);
    const users: string[] = [];
    const reports: string[] = [];
    let admin = '';
    let reason = '';
    let n = 0;

    beforeAll(async () => {
      worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
      const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0655.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
      admin = a!.id;
      const [r] = await owner<
        { key: string }[]
      >`SELECT key FROM report_reasons ORDER BY key LIMIT 1`;
      reason = r!.key;
    });

    afterAll(async () => {
      if (users.length > 0) {
        await locked(async () => {
          // moderation_actions refuses DELETE (trg_mod_actions_immutable): replica mode for those
          // rows and what refers to them; the rest in a plain transaction, so cascades still run.
          await owner.begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx`DELETE FROM appeal_evidence WHERE appeal_id IN
                     (SELECT id FROM appeals WHERE user_id = ANY (${lit(users)}::uuid[]))`;
            await tx`DELETE FROM appeals WHERE user_id = ANY (${lit(users)}::uuid[])`;
            await tx`DELETE FROM account_restrictions WHERE user_id = ANY (${lit(users)}::uuid[])`;
            await tx`DELETE FROM moderation_actions WHERE target_user_id = ANY (${lit(users)}::uuid[])`;
          });
          await owner.begin(async (tx) => {
            await tx`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
            await tx`DELETE FROM moderation_cases WHERE subject_user_id = ANY (${lit(users)}::uuid[])`;
            if (reports.length > 0) {
              await tx`DELETE FROM report_evidence WHERE report_id = ANY (${lit(reports)}::uuid[])`;
              await tx`DELETE FROM reports WHERE id = ANY (${lit(reports)}::uuid[])`;
            }
            await tx`DELETE FROM media_assets WHERE user_id = ANY (${lit(users)}::uuid[])`;
            await tx`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
          });
        });
      }
      if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
      await owner.end();
      await worker.close();
      await s3.stop();
    }, LOCK_WAIT_MS);

    const member = async () => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p0655.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
      users.push(row!.id);
      return row!.id;
    };

    /** An evidence asset of `user`. */
    const asset = async (user: string) => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${user}::uuid, 'evidence', ${`u/${user}/${run}-${(n += 1)}/upload`}, 'image/jpeg', 9,
              'active')
      RETURNING id::text AS id`;
      return row!.id;
    };

    /** A report case about `subject` (open or not; this part looks only at the appeal). */
    const reportCase = async (subject: string) => {
      const reporter = await member();
      const [r] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                           severity, sla_due_at)
      VALUES (${reporter}::uuid, ${subject}::uuid, 'user', 'spec_profile', ${reason}, 3,
              now() + interval '1 day')
      RETURNING id::text AS id`;
      reports.push(r!.id);
      const [c] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status, sla_due_at)
      VALUES ('report', ${subject}::uuid, 'reports', ${r!.id}::uuid, 'closed', now() + interval '1 day')
      RETURNING id::text AS id`;
      return { caseId: c!.id, reportId: r!.id };
    };

    interface AppealSpec {
      status: 'submitted' | 'in_review' | 'upheld' | 'overturned' | 'withdrawn';
      /** An interval ago, or null for no decision time. */
      decidedAgo?: string | null;
      caseId?: string | null;
      via?: 'action' | 'restriction';
      appellant?: string;
      /** An interval ago for created_at (default now). */
      createdAgo?: string;
    }

    /** An appeal of an action (optionally on `caseId`), with its evidence on a new asset. */
    const appeal = async (spec: AppealSpec) => {
      const user = spec.appellant ?? (await member());
      const via = spec.via ?? 'action';
      const [action] = await owner<{ id: string }[]>`
      INSERT INTO moderation_actions (case_id, actor_kind, target_user_id, target_type, target_id,
                                      action, reason_code)
      VALUES (${spec.caseId ?? null}::uuid, 'system', ${user}::uuid, 'user', ${user}::uuid,
              ${via === 'action' ? 'warn' : 'restrict'}::moderation_action_t, 'synthetic')
      RETURNING id::text AS id`;
      let restriction: string | null = null;
      if (via === 'restriction') {
        const [row] = await owner<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, action_id)
        VALUES (${user}::uuid, 'restricted', 'moderator', 'synthetic', ${action!.id}::uuid)
        RETURNING id::text AS id`;
        restriction = row!.id;
      }
      const decided = ['upheld', 'overturned'].includes(spec.status);
      const ago = spec.decidedAgo === undefined ? '13 months' : spec.decidedAgo;
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO appeals (user_id, restriction_id, moderation_action_id, text, status,
                           member_message_key, decision_note, decided_at, created_at)
      VALUES (${user}::uuid, ${restriction}::uuid,
              ${restriction === null ? action!.id : null}::uuid, 'Synthetic appeal',
              ${spec.status}::appeal_status_t, ${decided ? 'synthetic.key' : null},
              ${decided ? 'Synthetic note' : null},
              CASE WHEN ${ago}::text IS NULL THEN NULL ELSE now() - ${ago}::text::interval END,
              now() - ${spec.createdAgo ?? '0 seconds'}::text::interval)
      RETURNING id::text AS id`;
      const media = await asset(user);
      const [ev] = await owner<{ id: string }[]>`
      INSERT INTO appeal_evidence (appeal_id, media_id) VALUES (${row!.id}::uuid, ${media}::uuid)
      RETURNING id::text AS id`;
      return { id: row!.id, user, media, evidence: ev!.id };
    };

    const hold = async (kind: string, id: string, status = 'pending_approval') => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
      VALUES (${kind}, ${id}::uuid, 'Synthetic hold', ${admin}::uuid, now() + interval '30 days',
              ${status})
      RETURNING id::text AS id`;
      return row!.id;
    };
    const release = (id: string) => owner`
    UPDATE legal_holds SET status = 'released', released_at = now(), released_by = ${admin}::uuid
     WHERE id = ${id}::uuid`;

    const exists = async (id: string) =>
      (await owner`SELECT 1 FROM appeal_evidence WHERE id = ${id}::uuid`).length === 1;
    const assetStatus = async (id: string) =>
      (
        await owner<{ status: string }[]>`SELECT status::text AS status FROM media_assets
                                          WHERE id = ${id}::uuid`
      )[0]?.status ?? null;

    const purge = (
      scope: readonly string[],
      months = 12,
      options: Omit<AppealEvidenceOptions, 'onlyAppealIds'> = {},
    ) =>
      withRemoteConfigForTest({ [REPORT_EVIDENCE_MONTHS_KEY]: months }, () =>
        purgeAppealEvidence(worker, { ...options, onlyAppealIds: scope }),
      );

    test('expired against live: decided 13 months ago is deleted; 11 months ago, or still open, is kept', async () => {
      const expired = await appeal({ status: 'upheld' });
      const live = await appeal({ status: 'overturned', decidedAgo: '11 months' });
      const open = await appeal({ status: 'in_review', decidedAgo: null });
      const counts = await purge([expired.id, live.id, open.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 1, held: 0 });
      expect(await exists(expired.evidence)).toBe(false);
      expect(await exists(live.evidence)).toBe(true);
      expect(await exists(open.evidence)).toBe(true);
      expect(await assetStatus(expired.media)).toBe('deleted');
      expect(await assetStatus(live.media)).toBe('active');
    });

    test('a withdrawn appeal: with a decision time it is due; with none it is kept and counted in held (GAP-MOD09-83)', async () => {
      const stamped = await appeal({ status: 'withdrawn' });
      // Filed 14 months ago: nothing may stand in for the missing decision time.
      const unstamped = await appeal({
        status: 'withdrawn',
        decidedAgo: null,
        createdAgo: '14 months',
      });
      const counts = await purge([stamped.id, unstamped.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 1, held: 1 });
      expect(await exists(stamped.evidence)).toBe(false);
      expect(await exists(unstamped.evidence)).toBe(true);
      expect(await assetStatus(unstamped.media)).toBe('active');
    });

    test('a legal hold on the appellant, the case subject or a report of the case keeps it (pending or live); released, it goes', async () => {
      const byAppellant = await appeal({ status: 'upheld' });
      const subject = await member();
      const bySubject = await appeal({
        status: 'upheld',
        caseId: (await reportCase(subject)).caseId,
      });
      const ofReport = await reportCase(await member());
      const byReport = await appeal({ status: 'overturned', caseId: ofReport.caseId });
      const holds = [
        await hold('user', byAppellant.user, 'pending_approval'),
        await hold('user', subject, 'live'),
        await hold('report', ofReport.reportId, 'pending_approval'),
      ];
      const scope = [byAppellant.id, bySubject.id, byReport.id];
      expect(await purge(scope)).toEqual({ evidence: 0, assetsReleased: 0, held: 3 });
      for (const a of [byAppellant, bySubject, byReport])
        expect(await exists(a.evidence)).toBe(true);
      for (const id of holds) await release(id);
      expect(await purge(scope)).toEqual({ evidence: 3, assetsReleased: 3, held: 0 });
    });

    test("the case is found through the restriction's action too", async () => {
      const ofReport = await reportCase(await member());
      const restricted = await appeal({
        status: 'upheld',
        caseId: ofReport.caseId,
        via: 'restriction',
      });
      const id = await hold('report', ofReport.reportId, 'live');
      expect(await purge([restricted.id])).toEqual({ evidence: 0, assetsReleased: 0, held: 1 });
      await release(id);
      expect(await purge([restricted.id])).toEqual({ evidence: 1, assetsReleased: 1, held: 0 });
    });

    test('a shared asset survives: one still on live appeal evidence or on report evidence is not released', async () => {
      const expired = await appeal({ status: 'upheld' });
      const live = await appeal({ status: 'upheld', decidedAgo: '1 month' });
      await owner`INSERT INTO appeal_evidence (appeal_id, media_id)
                  VALUES (${live.id}::uuid, ${expired.media}::uuid)`;
      const second = await appeal({ status: 'upheld' });
      const r = await reportCase(second.user);
      await owner`INSERT INTO report_evidence (report_id, kind, media_id)
                  VALUES (${r.reportId}::uuid, 'screenshot', ${second.media}::uuid)`;
      const counts = await purge([expired.id, live.id, second.id]);
      expect(counts).toEqual({ evidence: 2, assetsReleased: 0, held: 0 });
      expect(await assetStatus(expired.media)).toBe('active');
      expect(await assetStatus(second.media)).toBe('active');
    });

    test('batches until a short one; a second run and an aborted run delete nothing more', async () => {
      const appeals = [];
      for (let i = 0; i < 3; i += 1) appeals.push(await appeal({ status: 'upheld' }));
      const scope = appeals.map((a) => a.id);
      expect(await purge(scope, 12, { batchSize: 2 })).toEqual({
        evidence: 3,
        assetsReleased: 3,
        held: 0,
      });
      expect(await purge(scope, 12, { batchSize: 2 })).toEqual({
        evidence: 0,
        assetsReleased: 0,
        held: 0,
      });
      const kept = await appeal({ status: 'upheld' });
      const controller = new AbortController();
      controller.abort();
      expect(await purge([kept.id], 12, { signal: controller.signal })).toEqual({
        evidence: 0,
        assetsReleased: 0,
        held: 0,
      });
      expect(await exists(kept.evidence)).toBe(true);
    });

    test('P-1063: a frozen copy is deleted with its row; without a store the row waits; a failed delete keeps both', async () => {
      const due = await appeal({ status: 'upheld' });
      const key = `e/frozen/a/${due.id}/${due.evidence}`;
      await owner`UPDATE appeal_evidence
                     SET frozen_key = ${key}, frozen_mime = 'image/png', frozen_at = now(),
                         frozen_state = 'copied'
                   WHERE id = ${due.evidence}::uuid`;
      s3.seed('media-originals', key, new TextEncoder().encode('copy'), 'image/png');
      const copyStored = () => s3.objects.has(`media-originals/${key}`);

      expect(await purge([due.id])).toEqual({ evidence: 0, assetsReleased: 0, held: 0 });
      expect(await exists(due.evidence)).toBe(true);

      const refusing = {
        ...originals,
        fetch: (() =>
          Promise.resolve(new Response('no', { status: 500 }))) as unknown as typeof fetch,
      };
      await expect(purge([due.id], 12, { copies: refusing })).rejects.toThrow();
      expect(await exists(due.evidence)).toBe(true);
      expect(copyStored()).toBe(true);

      expect(await purge([due.id], 12, { copies: originals })).toEqual({
        evidence: 1,
        assetsReleased: 1,
        held: 0,
      });
      expect(await exists(due.evidence)).toBe(false);
      expect(copyStored()).toBe(false);
    });

    test('the job logs counts only: no appeal, evidence, asset or member id', async () => {
      const gone = await appeal({ status: 'upheld' });
      const heldOne = await appeal({ status: 'withdrawn', decidedAgo: null });
      const logger = recordingLogger();
      await withRemoteConfigForTest({ [REPORT_EVIDENCE_MONTHS_KEY]: 12 }, () =>
        createRetentionPurge([
          appealEvidenceRetentionPart({ onlyAppealIds: [gone.id, heldOne.id] }),
        ]).handle({}, { database: worker, logger }),
      );
      expect(logger.lines).toEqual([
        {
          level: 'info',
          message: 'retention.purge part done',
          fields: { part: 'appeal-evidence', evidence: 1, assetsReleased: 1, held: 1 },
        },
      ]);
      const text = JSON.stringify(logger.lines);
      for (const id of [gone.id, gone.user, gone.media, gone.evidence, heldOne.id]) {
        expect(text).not.toContain(id);
      }
    });
  },
);
