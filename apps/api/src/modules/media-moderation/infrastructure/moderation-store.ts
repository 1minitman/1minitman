import { linkHeaders } from '../../../platform/storage/link-headers';
import {
  recomputeProfileStrength,
  strengthPlanOfRole,
  type Database,
  type Tx,
} from '@1minitman/db';
import { promptAnswers } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, smallint, timestamp, uuid } from 'drizzle-orm/pg-core';
import { ProblemError } from '../../../platform/errors';
import type { ObjectStorage } from '../../../platform/storage/port';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { scopeAllows, withAuditedAdminTx, type AuditFn } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import {
  claimCases,
  decideCases,
  escalateCases,
  openCasesFor,
  casesFor,
  caseQueueSort,
  releaseCases,
  scopeCondition,
  type CaseRow,
  uuidArray,
} from '../../review-queue/infrastructure/case-claims';
import { reviewCaseInScope } from '../../review-queue/domain/scope';
import type {
  CaseView,
  ModerationActor,
  ModerationStore,
  WriteEffects,
} from '../application/ports';
import {
  BULK_REFUSED_KINDS,
  planMediaDecision,
  planPromptDecision,
  type MediaDecisionInput,
  type MediaPlan,
  type MediaState,
  type PlanRefusal,
} from '../domain/decisions';

// A13 in PostgreSQL (MOD-04-API-05, TRX-206). Every write is one admin transaction with its
// audit row (`withAuditedAdminTx`) and, for a decision, one `moderation_actions` row per item.

/** The case kinds A13 reviews, each its own queue (the key is also the `queue` scope value). */
export const MEDIA_CASE_KINDS = ['media_review', 'face_mismatch_review'] as const;
/** The prompt queue has no cases; its key is the `queue` scope value for the Prompts tab. */
export const PROMPT_QUEUE = 'prompts';
const TAB_KINDS: Record<string, string> = {
  media: 'media_review',
  face_match: 'face_mismatch_review',
};
const SOURCE = 'media_assets';
const PERMISSION = 'media.moderate';

/** The columns the queue's keyset needs (no drizzle model of the table exists yet). */
const cases = pgTable('moderation_cases', {
  id: uuid('id').notNull(),
  priority: smallint('priority').notNull(),
  slaDueAt: timestamp('sla_due_at', { withTimezone: true }).notNull(),
});
/**
 * The media and face-match tabs page in the shared queue order (`CASE_QUEUE_ORDER`: priority,
 * then SLA, then the case id; P-1211, GAP-MOD04-26), so an escalated case comes first. The sort
 * was `oldest` (SLA and id) before: a cursor of it is refused with a 422 that says to start again.
 */
const mediaQueue = defineKeysetList({
  list: 'admin.media_queue',
  sorts: { queue: caseQueueSort(cases) },
  id: cases.id,
});
const promptQueue = defineKeysetList({
  list: 'admin.prompt_queue',
  sorts: { oldest: { column: promptAnswers.updatedAt, kind: 'timestamp', direction: 'asc' } },
  id: promptAnswers.id,
});

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const caseView = (row: CaseRow): CaseView => ({
  case_id: row.id,
  kind: row.kind as CaseView['kind'],
  status: row.status,
  priority: row.priority,
  sla_due_at: row.sla_due_at,
  claimed_by: row.claimed_by,
  claimed_at: row.claimed_at,
  escalated_at: row.escalated_at,
});

const refuse = (refusal: PlanRefusal): never => {
  switch (refusal.code) {
    case 'validation':
      throw new ProblemError('validation', {
        errors: [{ path: refusal.path, code: refusal.error, message: refusal.message }],
      });
    case 'illegal_state':
      throw new ProblemError('illegal_state', { detail: refusal.detail });
    case 'media_not_ready':
      throw new ProblemError('media_not_ready');
  }
};

type MediaRow = {
  id: string;
  user_id: string;
  kind: string;
  mime_type: string;
  status: MediaState['status'];
  moderation_status: MediaState['moderationStatus'];
  moderation_labels: Record<string, unknown>;
  face_match: MediaState['faceMatch'];
  face_match_score: number | null;
  ai_generated_score: number | null;
  colour_filter_detected: boolean;
  duration_ms: number | null;
  nickname: string | null;
  country: string | null;
  uploaded_at: string;
  is_main: boolean;
};

const MEDIA_COLUMNS = sql`m.id, m.user_id, m.kind::text AS kind, m.mime_type, m.status::text AS status,
  m.moderation_status::text AS moderation_status, m.moderation_labels,
  m.face_match::text AS face_match, m.face_match_score::float8 AS face_match_score,
  m.ai_generated_score::float8 AS ai_generated_score, m.colour_filter_detected, m.duration_ms,
  p.nickname, u.country::text AS country, ${iso(sql`m.created_at`)} AS uploaded_at,
  COALESCE(pm.is_main, false) AS is_main`;

const mediaRow = async (tx: Tx, mediaId: string, lock: boolean): Promise<MediaRow | undefined> => {
  const [row] = await tx.execute<MediaRow>(sql`
    SELECT ${MEDIA_COLUMNS}
      FROM media_assets m
      LEFT JOIN users u ON u.id = m.user_id
      LEFT JOIN profiles p ON p.user_id = m.user_id
      LEFT JOIN profile_media pm ON pm.media_id = m.id AND pm.user_id = m.user_id
     WHERE m.id = ${mediaId}::uuid
     ${lock ? sql`FOR UPDATE OF m` : sql``}`);
  return row;
};

const mediaFields = (row: MediaRow) => ({
  media_id: row.id,
  media_kind: row.kind,
  mime_type: row.mime_type,
  status: row.status,
  moderation_status: row.moderation_status,
  moderation_labels: row.moderation_labels,
  face_match: row.face_match,
  face_match_score: row.face_match_score,
  ai_generated_score: row.ai_generated_score,
  colour_filter_detected: row.colour_filter_detected,
  duration_ms: row.duration_ms,
  member: { user_id: row.user_id, nickname: row.nickname, country: row.country },
  uploaded_at: row.uploaded_at,
});

/** A media row is visible when one scope covers it: by country, by one of its queues, or own. */
const mediaInScope = (
  actor: ModerationActor,
  row: Pick<MediaRow, 'country'>,
  caseRows: readonly CaseRow[],
): boolean => {
  const queues = caseRows.length > 0 ? caseRows : [null];
  return queues.some((c) =>
    reviewCaseInScope(
      actor.scopes,
      {
        country: c?.country ?? row.country,
        queue: c?.kind ?? null,
        claimedBy: c?.claimed_by ?? null,
      },
      actor.adminId,
    ),
  );
};

/**
 * The upload range of A13's filters (P-0985, GAP-MOD04-55): UTC calendar days, both included, so
 * the end is the start of the day after `uploaded_to`.
 */
const uploadedRange = (
  column: SQL,
  query: { uploaded_from?: string | undefined; uploaded_to?: string | undefined },
) =>
  sql`${query.uploaded_from ? sql`AND ${column} >= (${query.uploaded_from}::date)::timestamp AT TIME ZONE 'UTC'` : sql``}
      ${query.uploaded_to ? sql`AND ${column} < ((${query.uploaded_to}::date + 1))::timestamp AT TIME ZONE 'UTC'` : sql``}`;

/**
 * GAP-MOD04-54 (P-0985, TRX-760): a voice prompt answer's recording has no media case, so the
 * case scopes above never reach it. It is in scope, for reading only, for exactly whom the prompts
 * tab shows the answer: the member's country, or the `prompts` queue, among the admin's
 * `media.moderate` scopes (the actor's scopes are that permission's). Only while the answer is
 * live; the answer is decided through its own route, never the media writes.
 */
const promptRecordingInScope = async (
  tx: Pick<Tx, 'execute'>,
  actor: ModerationActor,
  row: Pick<MediaRow, 'country'>,
  mediaId: string,
  caseRows: readonly CaseRow[],
): Promise<boolean> => {
  if (caseRows.length > 0) return false;
  if (!scopeAllows(actor.scopes, { country: row.country, queue: PROMPT_QUEUE }, actor.adminId)) {
    return false;
  }
  const [answer] = await tx.execute<{ live: boolean }>(sql`
    SELECT true AS live FROM prompt_answers
     WHERE media_id = ${mediaId}::uuid AND removed_at IS NULL LIMIT 1`);
  return answer !== undefined;
};

/**
 * The member's media lock (#385, P-0387): every transaction that changes a member's slots holds it,
 * taken before any row lock, so an admin decision and a member reorder never interleave (a reorder
 * rewrites the slot rows, and a decision's slot change would find the old row gone).
 */
const lockMemberMedia = (tx: Tx, memberId: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`media:${memberId}`}, 0))`);

/** The owners of `mediaIds`, sorted: bulk takes their locks in this one order. */
const ownersOf = async (tx: Tx, mediaIds: readonly string[]): Promise<string[]> =>
  (
    await tx.execute<{ user_id: string }>(sql`
      SELECT DISTINCT user_id::text AS user_id FROM media_assets
       WHERE id = ANY(${uuidArray(mediaIds)}) ORDER BY 1`)
  ).map((row) => row.user_id);

/**
 * The media, locked, with its open cases, or 404 when it is missing or out of scope. The member's
 * media lock comes first (re-taking it in the same transaction is a no-op).
 */
const loadForWrite = async (tx: Tx, actor: ModerationActor, mediaId: string) => {
  const [owner] = await ownersOf(tx, [mediaId]);
  if (!owner) throw new ProblemError('not_found');
  await lockMemberMedia(tx, owner);
  const row = await mediaRow(tx, mediaId, true);
  if (!row) throw new ProblemError('not_found');
  const open = await openCasesFor(tx, { table: SOURCE, id: mediaId, kinds: MEDIA_CASE_KINDS });
  const scopeRows =
    open.length > 0
      ? open
      : await casesFor(tx, { table: SOURCE, id: mediaId, kinds: MEDIA_CASE_KINDS });
  if (!mediaInScope(actor, row, scopeRows)) throw new ProblemError('not_found');
  return { row, open };
};

/** Takes the open cases for the actor; 409 when another reviewer holds one, or none is open. */
const takeCases = async (
  tx: Tx,
  actor: ModerationActor,
  row: MediaRow,
  open: readonly CaseRow[],
  timeoutMinutes: number,
): Promise<CaseRow[]> => {
  if (open.length === 0) {
    // Still in the pipeline, or nothing was ever queued for it.
    if (row.status === 'quarantine' || row.status === 'processing') {
      throw new ProblemError('media_not_ready');
    }
    throw new ProblemError('illegal_state', { detail: 'This media is not waiting for a review.' });
  }
  // One guarded UPDATE decides, under the row locks `openCasesFor` holds: a case held by another
  // reviewer within the timeout is left out, and any case left out is a refusal.
  const taken = await claimCases(
    tx,
    open.map((c) => c.id),
    actor.adminId,
    timeoutMinutes,
  );
  if (taken.length !== open.length) throw new ProblemError('already_claimed');
  return taken;
};

/** A reason's member message key, when the reason exists and has one (P-0646). */
const reasonRow = async (tx: Tx, domain: string, code: string) => {
  const [found] = await tx.execute<{ member_message_key: string | null }>(sql`
    SELECT member_message_key FROM decision_reasons
     WHERE domain = ${domain} AND code = ${code} AND is_active`);
  return found;
};

/**
 * The reason code is an active `media_reject` reason (rule 17); answers its member message key,
 * which the member's notice carries.
 */
const checkRejectReason = async (tx: Tx, code: string): Promise<string | null> => {
  const found = await reasonRow(tx, 'media_reject', code);
  if (!found) {
    throw new ProblemError('validation', {
      errors: [{ path: 'reason_code', code: 'not_allowed', message: 'Unknown reject reason' }],
    });
  }
  return found.member_message_key;
};

const effectsOf = (
  row: MediaRow,
  caseRows: readonly CaseRow[],
  extra: Partial<WriteEffects> = {},
): WriteEffects => ({
  memberId: row.user_id,
  country: row.country,
  queues: [...new Set(caseRows.map((c) => c.kind))],
  notify: null,
  ...extra,
});

/** A CHECK the plan did not foresee: refused with a readable message, never a raw one. */
const asIllegalState = (error: unknown): never => {
  const code =
    (error as { code?: string; cause?: { code?: string } }).code ??
    (error as { cause?: { code?: string } }).cause?.code;
  if (code === '23514') {
    throw new ProblemError('illegal_state', {
      detail: 'The media cannot take that state. Refresh it and choose another decision.',
    });
  }
  throw error;
};

/** Profile strength in the decision's own transaction (MOD-04-API-01's formula, TRX-069). */
const recomputeStrength = async (tx: Tx, memberId: string) => {
  await recomputeProfileStrength(tx, memberId, await strengthPlanOfRole(tx, memberId));
};

/** Applies one planned decision to one media inside the transaction. */
const applyMediaPlan = async (
  tx: Tx,
  actor: ModerationActor,
  row: MediaRow,
  taken: readonly CaseRow[],
  plan: MediaPlan,
  input: { reasonCode?: string; reason: string },
  audit: AuditFn | null,
): Promise<CaseRow[]> => {
  if (plan.cases === 'decide') {
    // P-1054 (TRX-830, M2): a reject or a hide schedules the purge, kept
    // `media.moderation_purge_days` (180 until the owner and counsel confirm) for a complaint or an
    // appeal, an earlier date (a member's delete) kept; an approval cancels it, except the date of a
    // member's own delete.
    const purgeReason =
      plan.status === 'rejected'
        ? 'moderation_rejected'
        : plan.status === 'hidden'
          ? 'moderation_hidden'
          : null;
    const purge = purgeReason
      ? sql`purge_reason = ${purgeReason},
            purge_after = LEAST(purge_after, now() + make_interval(days => COALESCE((
              SELECT CASE WHEN jsonb_typeof(value) = 'number' AND (value #>> '{}')::numeric BETWEEN 1 AND 730
                          THEN (value #>> '{}')::numeric::int END
                FROM remote_config WHERE key = 'media.moderation_purge_days'), 180)))`
      : plan.status === 'active'
        ? sql`purge_reason = NULL,
              purge_after = CASE WHEN deleted_at IS NULL THEN NULL ELSE purge_after END`
        : sql`purge_reason = purge_reason`;
    try {
      await tx.execute(sql`
        UPDATE media_assets
           SET status = ${plan.status}::media_status_t,
               moderation_status = ${plan.moderationStatus}::moderation_status_t,
               face_match = ${plan.faceMatch}::face_match_t,
               ${purge}
         WHERE id = ${row.id}::uuid`);
    } catch (error) {
      asIllegalState(error);
    }
    switch (plan.slot) {
      case 'unhide':
        // A slot the pipeline kept hidden for review shows again; a face mismatch has no slot
        // (rule 10) and stays without one until the member adds it.
        await tx.execute(sql`
          UPDATE profile_media SET hidden_reason = NULL, hidden_until = NULL
           WHERE media_id = ${row.id}::uuid AND hidden_reason = 'moderation'`);
        // Rule 18: a new main photo that passes lifts a main-photo hide (TRX-212), and only that
        // reason: a sanction's `restricted`, or any other, stays.
        if (row.is_main) {
          await tx.execute(sql`
            UPDATE profiles SET is_hidden = false, hidden_reason = NULL
             WHERE user_id = ${row.user_id}::uuid AND hidden_reason = 'main_photo'`);
        }
        break;
      case 'remove':
        await tx.execute(sql`DELETE FROM profile_media WHERE media_id = ${row.id}::uuid`);
        break;
      case 'hide':
        await tx.execute(sql`
          UPDATE profile_media SET hidden_reason = 'moderation'
           WHERE media_id = ${row.id}::uuid AND NOT is_main`);
        break;
      case 'none':
        break;
    }
    if (plan.hideProfile) {
      // Rule 18: the main photo is never hidden alone; the profile is, until a new main passes,
      // with its own reason (TRX-212). A profile hidden already keeps its reason: a sanction's
      // `restricted` is never replaced by one a main photo can lift.
      await tx.execute(sql`
        UPDATE profiles SET is_hidden = true, hidden_reason = 'main_photo'
         WHERE user_id = ${row.user_id}::uuid AND NOT is_hidden`);
    }
  }
  const closed =
    plan.cases === 'decide'
      ? await decideCases(
          tx,
          taken.map((c) => c.id),
          plan.action,
        )
      : await escalateCases(
          tx,
          taken.map((c) => c.id),
        );
  await tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note)
    VALUES (${taken[0]?.id ?? null}::uuid, 'admin', ${actor.adminId}::uuid, ${row.user_id}::uuid,
            'media_asset', ${row.id}::uuid, ${plan.action}::moderation_action_t,
            ${input.reasonCode ?? plan.action}, ${input.reason})`);
  if (audit) {
    await audit({
      action: plan.audit,
      targetType: 'media_asset',
      targetId: row.id,
      before: {
        status: row.status,
        moderation_status: row.moderation_status,
        face_match: row.face_match,
      },
      after: {
        status: plan.status,
        moderation_status: plan.moderationStatus,
        face_match: plan.faceMatch,
        reason_code: input.reasonCode ?? null,
      },
      plain: ['status', 'moderation_status', 'face_match', 'reason_code'],
    });
  }
  return closed;
};

const planOrRefuse = (row: MediaRow, input: MediaDecisionInput): MediaPlan => {
  const plan = planMediaDecision(
    {
      kind: row.kind,
      status: row.status,
      moderationStatus: row.moderation_status,
      faceMatch: row.face_match,
      colourFilter: row.colour_filter_detected,
      isMain: row.is_main,
    },
    input,
  );
  return 'code' in plan ? refuse(plan) : plan;
};

/**
 * A preview link's life when `storage.download_url_seconds` is not read: the console's 5 minutes
 * [ADM A01]; the key is bounded to at most 300 (migration 0281, P-0995).
 */
const PREVIEW_SECONDS = 300;

/**
 * The rendition the face matcher and moderator saw, in the variants bucket: `review` when the
 * transcoder wrote one, else `original` (the upload with EXIF and GPS stripped). The raw upload in
 * quarantine is never signed. None: the media is still processing.
 */
/** `u/<user>/<media>/<rendition>`: the variants key `media.process` writes (as the variant signer). */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RENDITION_KEY = new RegExp(`^u/${UUID}/${UUID}/[A-Za-z0-9._-]{1,80}$`);

const previewOf = (
  variants: Record<string, { key?: unknown; mime?: unknown }> | null,
  storage: Pick<ObjectStorage, 'presignDownload'> | undefined,
  seconds: number = PREVIEW_SECONDS,
) => {
  const rendition = variants?.review ?? variants?.original;
  if (!storage || !rendition || typeof rendition.key !== 'string') return null;
  // P-1055 (TRX-831): only a rendition key the pipeline makes is signed, with the type it kept.
  if (!RENDITION_KEY.test(rendition.key)) return null;
  const link = storage.presignDownload(
    { bucket: 'variants', key: rendition.key },
    {
      expiresInSeconds: seconds,
      ...linkHeaders(typeof rendition.mime === 'string' ? rendition.mime : null),
    },
  );
  return {
    url: link.url,
    mime_type: typeof rendition.mime === 'string' ? rendition.mime : '',
    expires_at: link.expiresAt.toISOString(),
  };
};

type Variants = Record<string, { key?: unknown; mime?: unknown; bytes?: unknown }> | null;

/** The member-safe blurred photo (P-0445) is not what a moderator decides on. */
const NOT_A_THUMBNAIL = new Set(['blurred']);

/**
 * A queue card's thumbnail (P-0891): the smallest rendition the pipeline kept, by its stored
 * size, else the review rendition; never the blurred one, never the raw upload. Null while the
 * media is still processing.
 */
const thumbnailOf = (
  variants: Variants,
  storage: Pick<ObjectStorage, 'presignDownload'> | undefined,
  seconds: number = PREVIEW_SECONDS,
) => {
  if (!storage || !variants) return { preview_url: null, preview_expires_at: null };
  const kept = Object.entries(variants).filter(
    ([name, rendition]) => !NOT_A_THUMBNAIL.has(name) && typeof rendition.key === 'string',
  );
  const sized = kept.filter(([, rendition]) => typeof rendition.bytes === 'number');
  const [, smallest] =
    sized.length > 0
      ? sized.reduce((best, next) =>
          (next[1].bytes as number) < (best[1].bytes as number) ? next : best,
        )
      : (kept.find(([name]) => name === 'review') ?? kept[0] ?? [null, null]);
  if (!smallest || !RENDITION_KEY.test(smallest.key as string)) {
    return { preview_url: null, preview_expires_at: null };
  }
  const link = storage.presignDownload(
    { bucket: 'variants', key: smallest.key as string },
    {
      expiresInSeconds: seconds,
      ...linkHeaders(typeof smallest.mime === 'string' ? smallest.mime : null),
    },
  );
  return { preview_url: link.url, preview_expires_at: link.expiresAt.toISOString() };
};

/** P-1007 (TRX-783): A13's moderation-history rows, admin-managed within 1..100. */
export const MEDIA_HISTORY_SETTINGS = {
  'media.history_max': { fallback: 50, min: 1, max: 100 },
} as const;

export const postgresModerationStore = (
  database: Database,
  deps: {
    storage?: Pick<ObjectStorage, 'presignDownload'>;
    /** Reads `storage.download_url_seconds` for a preview link (P-0995); 300 s without it. */
    linkSeconds?: () => Promise<number>;
    /** `media.history_max`, read per detail (P-1007); else 50. */
    historyMax?: () => number;
  } = {},
): ModerationStore => ({
  async queue(actor, query) {
    const seconds = deps.linkSeconds ? await deps.linkSeconds() : PREVIEW_SECONDS;
    if (query.tab === 'group_avatars') {
      // MOD-12 ships groups; until `groups.enabled` and its avatars, the tab is empty.
      return { items: [], next_cursor: null, prev_cursor: null, has_more: false };
    }
    if (query.tab === 'prompts') {
      const page = promptQueue.plan({ ...query, sort: 'oldest' });
      const rows = await database.db.execute<
        Record<string, unknown> & { id: string; cursor_key: string }
      >(sql`
        SELECT prompt_answers.id, prompt_answers.prompt_id, pr.key AS prompt_key,
               prompt_answers.kind::text AS kind, prompt_answers.text_answer,
               prompt_answers.transcript, prompt_answers.media_id,
               prompt_answers.moderation_status::text AS moderation_status,
               prompt_answers.moderation_labels, prompt_answers.user_id, p.nickname,
               u.country::text AS country, ${iso(sql`prompt_answers.updated_at`)} AS updated_at,
               ${page.key} AS cursor_key
          FROM prompt_answers
          JOIN prompts pr ON pr.id = prompt_answers.prompt_id
          LEFT JOIN users u ON u.id = prompt_answers.user_id
          LEFT JOIN profiles p ON p.user_id = prompt_answers.user_id
         WHERE prompt_answers.removed_at IS NULL
           AND prompt_answers.moderation_status IN ('pending', 'flagged')
           AND ${scopeCondition(actor.scopes, actor.adminId, {
             country: sql`u.country`,
             queue: sql`${PROMPT_QUEUE}::text`,
             claimedBy: null,
           })}
           ${query.country ? sql`AND u.country = ${query.country}` : sql``}
           ${query.label ? sql`AND prompt_answers.moderation_labels ? ${query.label}` : sql``}
           ${uploadedRange(sql`prompt_answers.created_at`, query)}
           ${page.where ? sql`AND ${page.where}` : sql``}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`);
      return page.toResponse([...rows], (row) => ({
        type: 'prompt' as const,
        answer_id: row.id,
        prompt_id: row.prompt_id,
        prompt_key: row.prompt_key,
        kind: row.kind,
        text: row.text_answer,
        transcript: row.transcript,
        media_id: row.media_id,
        moderation_status: row.moderation_status,
        moderation_labels: row.moderation_labels,
        member: { user_id: row.user_id, nickname: row.nickname, country: row.country },
        updated_at: row.updated_at,
      }));
    }
    const kind = TAB_KINDS[query.tab]!;
    const page = mediaQueue.plan({ ...query, sort: 'queue' });
    const rows = await database.db.execute<
      MediaRow &
        Omit<CaseRow, 'status' | 'kind' | 'country'> & {
          case_id: string;
          case_kind: string;
          case_status: CaseRow['status'];
          media_id: string;
          variants: Variants;
          cursor_key: string;
        }
    >(sql`
      SELECT moderation_cases.id, moderation_cases.id AS case_id,
             moderation_cases.kind::text AS case_kind, moderation_cases.status::text AS case_status,
             moderation_cases.priority, ${iso(sql`moderation_cases.sla_due_at`)} AS sla_due_at,
             moderation_cases.claimed_by, ${iso(sql`moderation_cases.claimed_at`)} AS claimed_at,
             ${iso(sql`moderation_cases.escalated_at`)} AS escalated_at,
             m.id AS media_id, m.user_id, m.kind::text AS kind, m.mime_type,
             m.status::text AS status, m.moderation_status::text AS moderation_status,
             m.moderation_labels, m.face_match::text AS face_match,
             m.face_match_score::float8 AS face_match_score,
             m.ai_generated_score::float8 AS ai_generated_score, m.colour_filter_detected,
             m.duration_ms, m.variants, p.nickname, u.country::text AS country,
             ${iso(sql`m.created_at`)} AS uploaded_at, ${page.key} AS cursor_key
        FROM moderation_cases
        JOIN media_assets m ON m.id = moderation_cases.source_id
        LEFT JOIN users u ON u.id = m.user_id
        LEFT JOIN profiles p ON p.user_id = m.user_id
       WHERE moderation_cases.source_table = ${SOURCE}
         AND moderation_cases.kind::text = ${kind}
         AND moderation_cases.status IN ('queued', 'claimed')
         AND ${scopeCondition(actor.scopes, actor.adminId, {
           country: sql`COALESCE(moderation_cases.country, u.country)`,
           queue: sql`moderation_cases.kind::text`,
           claimedBy: sql`moderation_cases.claimed_by`,
         })}
         ${query.kind ? sql`AND m.kind::text = ${query.kind}` : sql``}
         ${query.country ? sql`AND COALESCE(moderation_cases.country, u.country) = ${query.country}` : sql``}
         ${query.label ? sql`AND m.moderation_labels ? ${query.label}` : sql``}
         ${query.face_match ? sql`AND m.face_match = ${query.face_match}::face_match_t` : sql``}
         ${uploadedRange(sql`m.created_at`, query)}
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)}
       LIMIT ${page.fetch}`);
    return page.toResponse([...rows], (row) => ({
      type: 'media' as const,
      case_id: row.case_id,
      kind: row.case_kind,
      case_status: row.case_status,
      priority: row.priority,
      sla_due_at: row.sla_due_at,
      claimed_by: row.claimed_by,
      claimed_at: row.claimed_at,
      escalated_at: row.escalated_at,
      ...mediaFields({ ...row, id: row.media_id, is_main: false }),
      ...thumbnailOf(row.variants, deps.storage, seconds),
    }));
  },

  async rejectReasons() {
    return [
      ...(await database.db.execute<{
        code: string;
        label_key: string;
        member_message_key: string | null;
        sort: number;
      }>(sql`
        SELECT code, label_key, member_message_key, sort::int AS sort FROM decision_reasons
         WHERE domain = 'media_reject' AND is_active
         ORDER BY sort, code`)),
    ];
  },

  // P-1042 (TRX-818): opening one item shows the owner's photo or recording (a signed preview),
  // so it writes `member.view` for the owner in the read's transaction. A 404 (unknown or outside
  // scope) rolls back and writes nothing.
  async detail(actor, mediaId) {
    const seconds = deps.linkSeconds ? await deps.linkSeconds() : PREVIEW_SECONDS;
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await mediaRow(tx, mediaId, false);
      if (!row) throw new ProblemError('not_found');
      const all = await casesFor(tx, {
        table: SOURCE,
        id: mediaId,
        kinds: MEDIA_CASE_KINDS,
      });
      if (
        !mediaInScope(actor, row, all) &&
        !(await promptRecordingInScope(tx, actor, row, mediaId, all))
      ) {
        throw new ProblemError('not_found');
      }
      const actions = await tx.execute<{
        id: string;
        action: string;
        reason_code: string;
        admin_id: string | null;
        created_at: string;
      }>(sql`
        SELECT id, action::text AS action, reason_code, admin_id, ${iso(sql`created_at`)} AS created_at
          FROM moderation_actions
         WHERE target_type = 'media_asset' AND target_id = ${mediaId}::uuid
         ORDER BY created_at DESC, id DESC
         LIMIT ${deps.historyMax?.() ?? MEDIA_HISTORY_SETTINGS['media.history_max'].fallback}`);
      const [stored] = await tx.execute<{ variants: Parameters<typeof previewOf>[0] }>(sql`
        SELECT variants FROM media_assets WHERE id = ${mediaId}::uuid`);
      await recordMemberView(audit, row.user_id);
      return {
        ...mediaFields(row),
        preview: previewOf(stored?.variants ?? null, deps.storage, seconds),
        cases: all.map(caseView),
        actions: [...actions],
      };
    });
  },

  claim(actor, mediaId, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { row, open } = await loadForWrite(tx, actor, mediaId);
      const taken = await takeCases(tx, actor, row, open, timeoutMinutes);
      await audit({
        action: 'media.claim',
        targetType: 'media_asset',
        targetId: mediaId,
        after: { case_ids: taken.map((c) => c.id) },
        plain: ['case_ids'],
      });
      return { media_id: mediaId, cases: taken.map(caseView), effects: effectsOf(row, taken) };
    });
  },

  release(actor, mediaId) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { row, open } = await loadForWrite(tx, actor, mediaId);
      const mine = open.filter((c) => c.status === 'claimed' && c.claimed_by === actor.adminId);
      if (mine.length === 0) {
        if (open.some((c) => c.status === 'claimed')) throw new ProblemError('already_claimed');
        throw new ProblemError('illegal_state', {
          detail: 'You do not hold a claim on this media.',
        });
      }
      const released = await releaseCases(
        tx,
        mine.map((c) => c.id),
        actor.adminId,
      );
      await audit({
        action: 'media.release',
        targetType: 'media_asset',
        targetId: mediaId,
        after: { case_ids: released.map((c) => c.id) },
        plain: ['case_ids'],
      });
      return {
        media_id: mediaId,
        cases: released.map(caseView),
        effects: effectsOf(row, released),
      };
    });
  },

  decide(actor, mediaId, input, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const { row, open } = await loadForWrite(tx, actor, mediaId);
      const plan = planOrRefuse(row, {
        decision: input.decision,
        faceMatch: input.face_match,
        reasonCode: input.reason_code,
      });
      const messageKey = input.reason_code ? await checkRejectReason(tx, input.reason_code) : null;
      const taken = await takeCases(tx, actor, row, open, timeoutMinutes);
      const closed = await applyMediaPlan(
        tx,
        actor,
        row,
        taken,
        plan,
        { reasonCode: input.reason_code, reason: input.reason },
        audit,
      );
      if (plan.cases === 'decide') await recomputeStrength(tx, row.user_id);
      return {
        media_id: mediaId,
        status: plan.status,
        moderation_status: plan.moderationStatus,
        face_match: plan.faceMatch,
        cases: closed.map(caseView),
        effects: effectsOf(row, closed, {
          notify:
            plan.notify && input.reason_code
              ? {
                  kind: 'media_rejected',
                  reasonCode: input.reason_code,
                  memberMessageKey: messageKey,
                }
              : null,
        }),
      };
    });
  },

  bulkDecide(actor, input, timeoutMinutes) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const messageKey = input.reason_code ? await checkRejectReason(tx, input.reason_code) : null;
      const ids = [...new Set(input.media_ids)].sort();
      // Every member's media lock first, in one order, so two bulk decisions never deadlock.
      for (const owner of await ownersOf(tx, ids)) await lockMemberMedia(tx, owner);
      const effects: WriteEffects[] = [];
      for (const mediaId of ids) {
        const { row, open } = await loadForWrite(tx, actor, mediaId);
        if (BULK_REFUSED_KINDS.has(row.kind)) {
          throw new ProblemError('validation', {
            errors: [
              {
                path: 'media_ids',
                code: 'not_allowed',
                message: 'Voice is never decided in bulk; review it on its own.',
              },
            ],
          });
        }
        const plan = planOrRefuse(row, { decision: input.decision, reasonCode: input.reason_code });
        const taken = await takeCases(tx, actor, row, open, timeoutMinutes);
        const closed = await applyMediaPlan(
          tx,
          actor,
          row,
          taken,
          plan,
          { reasonCode: input.reason_code, reason: input.reason },
          null,
        );
        await recomputeStrength(tx, row.user_id);
        effects.push(
          effectsOf(row, closed, {
            notify:
              plan.notify && input.reason_code
                ? {
                    kind: 'media_rejected',
                    reasonCode: input.reason_code,
                    memberMessageKey: messageKey,
                  }
                : null,
          }),
        );
      }
      await audit({
        action: 'media.bulk_decide',
        targetType: 'media_asset',
        after: { decision: input.decision, media_ids: ids, reason_code: input.reason_code ?? null },
        plain: ['decision', 'media_ids', 'reason_code'],
      });
      return { decided: ids.length, media_ids: ids, effects };
    });
  },

  decidePrompt(actor, answerId, input, production) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const [answer] = await tx.execute<{
        id: string;
        user_id: string;
        country: string | null;
        moderation_status: string;
        removed_at: string | null;
      }>(sql`
        SELECT a.id, a.user_id, u.country::text AS country,
               a.moderation_status::text AS moderation_status, ${iso(sql`a.removed_at`)} AS removed_at
          FROM prompt_answers a LEFT JOIN users u ON u.id = a.user_id
         WHERE a.id = ${answerId}::uuid
         FOR UPDATE OF a`);
      if (
        !answer ||
        !scopeAllows(actor.scopes, { country: answer.country, queue: PROMPT_QUEUE }, actor.adminId)
      ) {
        throw new ProblemError('not_found');
      }
      const plan = planPromptDecision(
        { removed: answer.removed_at !== null },
        { decision: input.decision, reasonCode: input.reason_code },
        production,
      );
      if ('code' in plan) return refuse(plan);
      const [after] = await tx.execute<{
        moderation_status: string;
        removed_at: string | null;
      }>(sql`
        UPDATE prompt_answers
           SET moderation_status = ${plan.moderationStatus}::moderation_status_t
               ${
                 plan.remove
                   ? sql`, removed_at = now(), removed_by_kind = 'admin', undo_until = NULL,
                        removed_reason_code = ${input.reason_code ?? null}`
                   : sql``
               }
         WHERE id = ${answerId}::uuid
        RETURNING moderation_status::text AS moderation_status, ${iso(sql`removed_at`)} AS removed_at`);
      if (plan.remove) await recomputeStrength(tx, answer.user_id);
      await tx.execute(sql`
        INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type, target_id,
                                        action, reason_code, note)
        VALUES ('admin', ${actor.adminId}::uuid, ${answer.user_id}::uuid, 'prompt_answer',
                ${answerId}::uuid, ${plan.action}::moderation_action_t,
                ${input.reason_code ?? input.decision}, ${input.reason})`);
      await audit({
        action: plan.audit,
        targetType: 'prompt_answer',
        targetId: answerId,
        before: { moderation_status: answer.moderation_status, removed: false },
        after: {
          moderation_status: plan.moderationStatus,
          removed: plan.remove,
          reason_code: input.reason_code ?? null,
        },
        plain: ['moderation_status', 'removed', 'reason_code'],
      });
      return {
        answer_id: answerId,
        moderation_status: after!.moderation_status,
        removed_at: after!.removed_at,
        effects: {
          memberId: answer.user_id,
          country: answer.country,
          queues: [PROMPT_QUEUE],
          notify:
            plan.remove && input.reason_code
              ? {
                  kind: 'prompt_removed',
                  reasonCode: input.reason_code,
                  // No prompt_remove reasons are seeded yet (GAP-MOD04-12): null until they are.
                  memberMessageKey:
                    (await reasonRow(tx, 'prompt_remove', input.reason_code))?.member_message_key ??
                    null,
                }
              : null,
        },
      };
    });
  },
});

export { PERMISSION as MODERATION_PERMISSION };

/** A04's count of this queue (P-0893): open and overdue, as its list counts them, in scope. */
export const mediaQueueCounts = async (
  database: Database,
  actor: Pick<ModerationActor, 'adminId' | 'scopes'>,
): Promise<{ open: number; overdue: number }> => {
  const [row] = await database.db.execute<{ open: number; overdue: number }>(sql`
    SELECT count(*)::int AS open,
           (count(*) FILTER (WHERE moderation_cases.sla_due_at < now()))::int AS overdue
      FROM moderation_cases
      JOIN media_assets m ON m.id = moderation_cases.source_id
      LEFT JOIN users u ON u.id = m.user_id
     WHERE moderation_cases.source_table = ${SOURCE}
       AND moderation_cases.kind::text IN (${sql.join(
         MEDIA_CASE_KINDS.map((kind) => sql`${kind}`),
         sql`, `,
       )})
       AND moderation_cases.status IN ('queued', 'claimed')
       AND ${scopeCondition(actor.scopes, actor.adminId, {
         country: sql`COALESCE(moderation_cases.country, u.country)`,
         queue: sql`moderation_cases.kind::text`,
         claimedBy: sql`moderation_cases.claimed_by`,
       })}`);
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};
