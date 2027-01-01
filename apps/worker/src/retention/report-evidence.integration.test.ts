import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { createRetentionPurge } from '../jobs/retention-purge';
import { runMediaPurge } from '../media/purge';
import type { MediaStorage } from '../media/settings';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  purgeReportEvidence,
  REPORT_EVIDENCE_MONTHS_KEY,
  reportEvidenceRetentionPart,
  type ReportEvidenceOptions,
} from './report-evidence';

// The report-evidence part of retention.purge on PostgreSQL, as app_worker (MOD-16-WRK-03, P-0652;
// TRX-433; 1MM-DB-06: report_evidence 12 months after resolution, deleted unless on legal hold;
// MOD-16 plan §8 row 10: an expired and a live row for the rule). Fixtures are written by the
// owner login (app_worker may not insert evidence, roles.sql). Every run is limited to this file's
// own reports (`onlyReportIds`; the suites share a database), the months key is set only through
// withRemoteConfigForTest, and members are removed under the shared lock.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'retention.purge report-evidence part',
  () => {
    let worker: Database;
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const s3 = startLocalS3();
    const target = (bucket: string) => ({
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket,
    });
    const storage = (): MediaStorage => ({
      ok: true,
      targets: {
        quarantine: target('media-quarantine'),
        originals: target('media-originals'),
        variants: target('media-variants'),
      },
    });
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
      VALUES (${`p0652.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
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
            if (reports.length > 0) {
              await tx`DELETE FROM moderation_cases WHERE source_table = 'reports'
                       AND source_id = ANY (${lit(reports)}::uuid[])`;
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
      VALUES (${`p0652.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
      users.push(row!.id);
      return row!.id;
    };

    /** A report of one member by another, resolved `resolvedAgo` ago (an interval), or open. */
    const report = async (resolvedAgo: string | null = '13 months') => {
      const reporter = await member();
      const reported = await member();
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                           severity, sla_due_at, status, resolved_at)
      VALUES (${reporter}::uuid, ${reported}::uuid, 'user', 'spec_profile', ${reason}, 3,
              now() + interval '1 day',
              ${resolvedAgo === null ? 'open' : 'actioned'}::report_status_t,
              CASE WHEN ${resolvedAgo}::text IS NULL THEN NULL
                   ELSE now() - ${resolvedAgo}::text::interval END)
      RETURNING id::text AS id`;
      reports.push(row!.id);
      return { id: row!.id, reporter, reported };
    };

    /** An evidence row; a snapshot kind carries a synthetic snapshot. */
    const evidence = async (
      reportId: string,
      values: { kind?: string; mediaId?: string; conversationId?: string } = {},
    ) => {
      const kind = values.kind ?? 'message_snapshot';
      const snapshot = ['screenshot', 'media'].includes(kind) ? null : '{"synthetic":true}';
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO report_evidence (report_id, kind, conversation_id, media_id, snapshot)
      VALUES (${reportId}::uuid, ${kind}, ${values.conversationId ?? null}::uuid,
              ${values.mediaId ?? null}::uuid, ${snapshot}::text::jsonb)
      RETURNING id::text AS id`;
      return row!.id;
    };

    /** A media asset with its object in the double's buckets. */
    const asset = async (user: string, kind: 'evidence' | 'photo') => {
      const key = `u/${user}/${run}-${(n += 1)}/upload`;
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
      VALUES (${user}::uuid, ${kind}::media_kind_t, ${key}, 'image/jpeg', 9,
              ${kind === 'evidence' ? 'active' : 'hidden'}::media_status_t)
      RETURNING id::text AS id`;
      const bytes = new TextEncoder().encode('synthetic');
      s3.seed('media-quarantine', key, bytes, 'image/jpeg');
      s3.seed('media-originals', key, bytes, 'image/jpeg');
      return { id: row!.id, key };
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

    /** A report case in `status` ('queued' is open; 'decided' and 'closed' are over). */
    const reportCase = async (r: { id: string; reported: string }, status: string) => {
      const decided = status === 'decided';
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status, sla_due_at,
                                    decided_at, decision)
      VALUES ('report', ${r.reported}::uuid, 'reports', ${r.id}::uuid, ${status}::case_status_t,
              now() + interval '1 day', ${decided ? new Date() : null}::timestamptz,
              ${decided ? 'warn' : null}::moderation_action_t)
      RETURNING id::text AS id`;
      return row!.id;
    };

    /** An action on `caseId`, and an appeal of it (directly, or of the restriction it made). */
    const appeal = async (
      caseId: string,
      member: string,
      status: string,
      via: 'action' | 'restriction' = 'action',
    ) => {
      const [action] = await owner<{ id: string }[]>`
      INSERT INTO moderation_actions (case_id, actor_kind, target_user_id, target_type, target_id,
                                      action, reason_code)
      VALUES (${caseId}::uuid, 'system', ${member}::uuid, 'user', ${member}::uuid,
              ${via === 'action' ? 'warn' : 'restrict'}::moderation_action_t, 'synthetic')
      RETURNING id::text AS id`;
      let restriction: string | null = null;
      if (via === 'restriction') {
        const [row] = await owner<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, action_id)
        VALUES (${member}::uuid, 'restricted', 'moderator', 'synthetic', ${action!.id}::uuid)
        RETURNING id::text AS id`;
        restriction = row!.id;
      }
      const decided = ['upheld', 'overturned'].includes(status);
      await owner`
      INSERT INTO appeals (user_id, restriction_id, moderation_action_id, text, status,
                           member_message_key, decision_note)
      VALUES (${member}::uuid, ${restriction}::uuid,
              ${restriction === null ? action!.id : null}::uuid, 'Synthetic appeal',
              ${status}::appeal_status_t, ${decided ? 'synthetic.key' : null},
              ${decided ? 'Synthetic note' : null})`;
    };

    const exists = async (id: string) =>
      (await owner`SELECT 1 FROM report_evidence WHERE id = ${id}::uuid`).length === 1;
    const assetState = async (id: string) => {
      const [row] = await owner<{ status: string; deleted: boolean; due: boolean }[]>`
      SELECT status::text AS status, deleted_at IS NOT NULL AS deleted,
             purge_after IS NOT NULL AND purge_after <= now() AS due
        FROM media_assets WHERE id = ${id}::uuid`;
      return row ?? null;
    };

    /** One run over `scope` with the key at `months`. */
    const purge = (
      scope: readonly string[],
      months = 12,
      options: Omit<ReportEvidenceOptions, 'onlyReportIds'> = {},
    ) =>
      withRemoteConfigForTest({ [REPORT_EVIDENCE_MONTHS_KEY]: months }, () =>
        purgeReportEvidence(worker, { ...options, onlyReportIds: scope }),
      );

    test('expired against live: resolved 13 months ago is deleted; 11 months ago and unresolved are kept', async () => {
      const expired = await report('13 months');
      const live = await report('11 months');
      const open = await report(null);
      const gone = await evidence(expired.id);
      const recent = await evidence(live.id);
      const unresolved = await evidence(open.id);

      const counts = await purge([expired.id, live.id, open.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(gone)).toBe(false);
      expect(await exists(recent)).toBe(true);
      expect(await exists(unresolved)).toBe(true);
    });

    test('a legal hold on the report, the reported member, the reporter or the conversation keeps it (pending approval or live); a released hold does not', async () => {
      const byReport = await report();
      const byReported = await report();
      const byReporter = await report();
      const byConversation = await report();
      const conversation = crypto.randomUUID();
      const rows = [
        await evidence(byReport.id),
        await evidence(byReported.id),
        await evidence(byReporter.id),
        await evidence(byConversation.id, { conversationId: conversation }),
      ];
      const holds = [
        await hold('report', byReport.id, 'pending_approval'),
        await hold('user', byReported.reported, 'live'),
        await hold('user', byReporter.reporter, 'pending_approval'),
        await hold('conversation', conversation, 'live'),
      ];
      const scope = [byReport.id, byReported.id, byReporter.id, byConversation.id];

      const held = await purge(scope);
      expect(held).toEqual({ evidence: 0, assetsReleased: 0, held: 4 });
      for (const row of rows) expect(await exists(row)).toBe(true);

      for (const id of holds) await release(id);
      const released = await purge(scope);
      expect(released).toEqual({ evidence: 4, assetsReleased: 0, held: 0 });
      for (const row of rows) expect(await exists(row)).toBe(false);
    });

    test('an open case of the report keeps it, sourced on it or joined by it; a closed case does not', async () => {
      const sourced = await report();
      const joined = await report();
      const closed = await report();
      await reportCase(sourced, 'queued');
      // Another report's open case that this one joined (reports.case_id, GAP-MOD09-37).
      const other = await report(null);
      const shared = await reportCase(other, 'awaiting_member');
      await owner`UPDATE reports SET case_id = ${shared}::uuid WHERE id = ${joined.id}::uuid`;
      await reportCase(closed, 'closed');
      const kept = [await evidence(sourced.id), await evidence(joined.id)];
      const gone = await evidence(closed.id);

      const counts = await purge([sourced.id, joined.id, closed.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 0, held: 2 });
      for (const row of kept) expect(await exists(row)).toBe(true);
      expect(await exists(gone)).toBe(false);
    });

    test('an open appeal of an action on the report case keeps it (of the action or of its restriction); a decided appeal does not', async () => {
      const appealed = await report();
      const restricted = await report();
      const decided = await report();
      await appeal(await reportCase(appealed, 'closed'), appealed.reported, 'submitted');
      await appeal(
        await reportCase(restricted, 'closed'),
        restricted.reported,
        'in_review',
        'restriction',
      );
      await appeal(await reportCase(decided, 'closed'), decided.reported, 'upheld');
      const kept = [await evidence(appealed.id), await evidence(restricted.id)];
      const gone = await evidence(decided.id);

      const counts = await purge([appealed.id, restricted.id, decided.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 0, held: 2 });
      for (const row of kept) expect(await exists(row)).toBe(true);
      expect(await exists(gone)).toBe(false);
    });

    test('a screenshot asset is released with its evidence, and the media part then deletes its objects and its row', async () => {
      const r = await report();
      const shot = await asset(r.reporter, 'evidence');
      const row = await evidence(r.id, { kind: 'screenshot', mediaId: shot.id });

      const counts = await purge([r.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 1, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(shot.id)).toEqual({ status: 'deleted', deleted: true, due: true });

      // A later run of the media part (a minute on, so `purge_after < now` whatever the clocks).
      await runMediaPurge(
        { storage, appEnv: 'test', now: () => new Date(Date.now() + 60_000) },
        { database: worker, logger: recordingLogger() },
      );
      expect(await assetState(shot.id)).toBeNull();
      expect(s3.objects.has(`media-quarantine/${shot.key}`)).toBe(false);
      expect(s3.objects.has(`media-originals/${shot.key}`)).toBe(false);
    });

    test('a screenshot asset another evidence row or an appeal still uses is not released', async () => {
      const expired = await report();
      const live = await report('1 month');
      const withAppeal = await report();
      const sharedByReport = await asset(expired.reporter, 'evidence');
      const sharedByAppeal = await asset(withAppeal.reporter, 'evidence');
      await evidence(expired.id, { kind: 'screenshot', mediaId: sharedByReport.id });
      await evidence(live.id, { kind: 'screenshot', mediaId: sharedByReport.id });
      await evidence(withAppeal.id, { kind: 'screenshot', mediaId: sharedByAppeal.id });
      // An appeal of the reporter's own, on no case of these reports.
      const [action] = await owner<{ id: string }[]>`
      INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, action, reason_code)
      VALUES ('system', ${withAppeal.reporter}::uuid, 'user', 'warn', 'synthetic')
      RETURNING id::text AS id`;
      const [own] = await owner<{ id: string }[]>`
      INSERT INTO appeals (user_id, moderation_action_id, text)
      VALUES (${withAppeal.reporter}::uuid, ${action!.id}::uuid, 'Synthetic appeal')
      RETURNING id::text AS id`;
      await owner`INSERT INTO appeal_evidence (appeal_id, media_id)
                VALUES (${own!.id}::uuid, ${sharedByAppeal.id}::uuid)`;

      const counts = await purge([expired.id, live.id, withAppeal.id]);
      expect(counts).toEqual({ evidence: 2, assetsReleased: 0, held: 0 });
      expect(await assetState(sharedByReport.id)).toEqual({
        status: 'active',
        deleted: false,
        due: false,
      });
      expect(await assetState(sharedByAppeal.id)).toEqual({
        status: 'active',
        deleted: false,
        due: false,
      });
    });

    test("a 'media' snapshot's asset (a member's own photo) is never touched", async () => {
      const r = await report();
      const photo = await asset(r.reported, 'photo');
      const row = await evidence(r.id, { kind: 'media', mediaId: photo.id });

      const counts = await purge([r.id]);
      expect(counts).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(photo.id)).toEqual({ status: 'hidden', deleted: false, due: false });
    });

    test('a key of 1 month shortens the retention', async () => {
      const r = await report('2 months');
      const row = await evidence(r.id);
      expect(await purge([r.id], 12)).toEqual({ evidence: 0, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(true);
      expect(await purge([r.id], 1)).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
    });

    test('batches: a full batch is followed by another until a short one; a second run is a no-op', async () => {
      const r = await report();
      const rows = [];
      for (let i = 0; i < 5; i += 1) rows.push(await evidence(r.id));
      expect(await purge([r.id], 12, { batchSize: 2 })).toEqual({
        evidence: 5,
        assetsReleased: 0,
        held: 0,
      });
      for (const row of rows) expect(await exists(row)).toBe(false);

      // Exactly one full batch: the next (empty) batch ends the loop.
      const exact = await report();
      for (let i = 0; i < 2; i += 1) await evidence(exact.id);
      expect(await purge([exact.id], 12, { batchSize: 2 })).toEqual({
        evidence: 2,
        assetsReleased: 0,
        held: 0,
      });
      expect(await purge([r.id, exact.id], 12, { batchSize: 2 })).toEqual({
        evidence: 0,
        assetsReleased: 0,
        held: 0,
      });
    });

    test('P-1063: a frozen copy is deleted with its row, before it; without a store the row waits; a failed delete keeps both', async () => {
      const r = await report();
      const frozenRow = await evidence(r.id);
      const plainRow = await evidence(r.id);
      const key = `e/frozen/r/${r.id}/${frozenRow}`;
      await owner`UPDATE report_evidence
                     SET frozen_key = ${key}, frozen_mime = 'image/webp', frozen_at = now(),
                         frozen_state = 'copied'
                   WHERE id = ${frozenRow}::uuid`;
      s3.seed('media-originals', key, new TextEncoder().encode('copy'), 'image/webp');
      const copyStored = () => s3.objects.has(`media-originals/${key}`);

      // No store: the row with a copy is not due; the plain one goes.
      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(plainRow)).toBe(false);
      expect(await exists(frozenRow)).toBe(true);

      // A store that refuses the delete: the batch rolls back, the row and its copy stay.
      const refusing = {
        ...(storage() as Extract<MediaStorage, { ok: true }>).targets.originals,
        fetch: (() =>
          Promise.resolve(new Response('no', { status: 500 }))) as unknown as typeof fetch,
      };
      await expect(purge([r.id], 12, { copies: refusing })).rejects.toThrow();
      expect(await exists(frozenRow)).toBe(true);
      expect(copyStored()).toBe(true);

      // With the store: the copy goes, then the row.
      expect(
        await purge([r.id], 12, {
          copies: (storage() as Extract<MediaStorage, { ok: true }>).targets.originals,
        }),
      ).toEqual({
        evidence: 1,
        assetsReleased: 0,
        held: 0,
      });
      expect(await exists(frozenRow)).toBe(false);
      expect(copyStored()).toBe(false);
    });

    test('P-1063: the part deletes copies with the evidence token, skips them without storage in local and fails elsewhere', async () => {
      const r = await report();
      const row = await evidence(r.id);
      const key = `e/frozen/r/${r.id}/${row}`;
      await owner`UPDATE report_evidence
                     SET frozen_key = ${key}, frozen_mime = 'image/webp', frozen_at = now(),
                         frozen_state = 'copied'
                   WHERE id = ${row}::uuid`;
      s3.seed('media-originals', key, new TextEncoder().encode('copy'), 'image/webp');
      const runPart = (part: ReturnType<typeof reportEvidenceRetentionPart>) =>
        withRemoteConfigForTest({ [REPORT_EVIDENCE_MONTHS_KEY]: 12 }, () =>
          part.run({ database: worker, logger: recordingLogger() }),
        );
      const missing = (): MediaStorage => ({ ok: false, missing: ['R2_ACCESS_KEY_ID'] });
      await expect(
        runPart(
          reportEvidenceRetentionPart({
            storage: missing,
            appEnv: 'staging',
            onlyReportIds: [r.id],
          }),
        ),
      ).rejects.toThrow('retention.purge report-evidence is not configured: set R2_ACCESS_KEY_ID');
      expect(
        await runPart(
          reportEvidenceRetentionPart({ storage: missing, appEnv: 'local', onlyReportIds: [r.id] }),
        ),
      ).toEqual({ evidence: 0, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(true);

      const deletes: string[] = [];
      const withToken = (): MediaStorage => {
        const base = storage();
        if (!base.ok) return base;
        return {
          ...base,
          evidence: {
            quarantine: base.targets.quarantine,
            originals: {
              ...base.targets.originals,
              fetch: ((input: string | URL | Request, init?: RequestInit) => {
                deletes.push(`${init?.method} ${new URL(String(input)).pathname}`);
                return fetch(input, init);
              }) as typeof fetch,
            },
          },
        };
      };
      expect(
        await runPart(
          reportEvidenceRetentionPart({
            storage: withToken,
            appEnv: 'staging',
            onlyReportIds: [r.id],
          }),
        ),
      ).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(deletes).toEqual([`DELETE /media-originals/${key}`]);
      expect(s3.objects.has(`media-originals/${key}`)).toBe(false);
      expect(await exists(row)).toBe(false);
    });

    test('an aborted job deletes nothing', async () => {
      const r = await report();
      const row = await evidence(r.id);
      const controller = new AbortController();
      controller.abort();
      expect(await purge([r.id], 12, { signal: controller.signal })).toEqual({
        evidence: 0,
        assetsReleased: 0,
        held: 0,
      });
      expect(await exists(row)).toBe(true);
    });

    // Review of 16 Dec 2026 (holds 1–6): each test pins one term the suite above left free.

    test('a decided case is over, as a closed one: its evidence is deleted', async () => {
      const r = await report();
      await reportCase(r, 'decided');
      const row = await evidence(r.id);

      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
    });

    test('a withdrawn appeal is over, as an upheld one: its evidence is deleted', async () => {
      const withdrawn = await report();
      const overturned = await report();
      await appeal(await reportCase(withdrawn, 'closed'), withdrawn.reported, 'withdrawn');
      await appeal(await reportCase(overturned, 'closed'), overturned.reported, 'overturned');
      const rows = [await evidence(withdrawn.id), await evidence(overturned.id)];

      expect(await purge([withdrawn.id, overturned.id])).toEqual({
        evidence: 2,
        assetsReleased: 0,
        held: 0,
      });
      for (const row of rows) expect(await exists(row)).toBe(false);
    });

    test('a screenshot asset an age check also refers to is not released', async () => {
      const r = await report();
      const shot = await asset(r.reporter, 'evidence');
      await owner`
      INSERT INTO age_verification_requests (user_id, status, media_id, submitted_at)
      VALUES (${r.reporter}::uuid, 'open', ${shot.id}::uuid, now())`;
      const row = await evidence(r.id, { kind: 'screenshot', mediaId: shot.id });

      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(shot.id)).toEqual({ status: 'active', deleted: false, due: false });
    });

    test('a screenshot asset that is itself the subject of a report is not released', async () => {
      const r = await report();
      const shot = await asset(r.reporter, 'evidence');
      const [about] = await owner<{ id: string }[]>`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context,
                           reason_key, severity, sla_due_at)
      VALUES (${r.reported}::uuid, ${r.reporter}::uuid, 'media', ${shot.id}::uuid, 'spec_profile',
              ${reason}, 3, now() + interval '1 day')
      RETURNING id::text AS id`;
      reports.push(about!.id);
      const row = await evidence(r.id, { kind: 'screenshot', mediaId: shot.id });

      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(shot.id)).toEqual({ status: 'active', deleted: false, due: false });
    });

    test("a screenshot row whose asset is not of kind 'evidence' leaves the asset untouched", async () => {
      const r = await report();
      const photo = await asset(r.reporter, 'photo');
      const row = await evidence(r.id, { kind: 'screenshot', mediaId: photo.id });

      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(photo.id)).toEqual({ status: 'hidden', deleted: false, due: false });
    });

    test('a row that is not a screenshot never releases its evidence asset', async () => {
      const r = await report();
      const shot = await asset(r.reporter, 'evidence');
      const row = await evidence(r.id, { kind: 'message_snapshot', mediaId: shot.id });

      expect(await purge([r.id])).toEqual({ evidence: 1, assetsReleased: 0, held: 0 });
      expect(await exists(row)).toBe(false);
      expect(await assetState(shot.id)).toEqual({ status: 'active', deleted: false, due: false });
    });

    test('the job logs counts only: no report, evidence, asset or member id', async () => {
      const r = await report();
      const shot = await asset(r.reporter, 'evidence');
      const ids = [
        r.id,
        r.reporter,
        r.reported,
        shot.id,
        await evidence(r.id, { kind: 'screenshot', mediaId: shot.id }),
      ];
      const heldReport = await report();
      ids.push(heldReport.id, await evidence(heldReport.id));
      await hold('report', heldReport.id);
      const logger = recordingLogger();
      await withRemoteConfigForTest({ [REPORT_EVIDENCE_MONTHS_KEY]: 12 }, () =>
        createRetentionPurge([
          reportEvidenceRetentionPart({ onlyReportIds: [r.id, heldReport.id] }),
        ]).handle({}, { database: worker, logger }),
      );
      expect(logger.lines).toEqual([
        {
          level: 'info',
          message: 'retention.purge part done',
          fields: { part: 'report-evidence', evidence: 1, assetsReleased: 1, held: 1 },
        },
      ]);
      const text = JSON.stringify(logger.lines);
      for (const id of ids) expect(text).not.toContain(id);
    });
  },
);
