import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { appeals } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { linkHeaders } from '../../../platform/storage/link-headers';
import { DEFAULT_DOWNLOAD_URL_SECONDS, type ObjectStorage } from '../../../platform/storage/port';
import { withAuditedAdminTx, type Scope } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import { signEvidenceOriginal, variantKeyOf } from '../../member-profile';
import { claimCases, decideCases } from '../../review-queue';
import { CASE_HISTORY_SETTINGS } from '../../safety-cases/infrastructure/case-store';
import type {
  AppealActor,
  AppealDecided,
  AppealDecideInput,
  AppealDetailView,
  AppealEvidenceView,
  AppealListQuery,
  AppealPage,
  AppealStore,
  CreditPort,
  LiftPort,
} from '../application/ports';
import { APPEAL_QUEUE, appealVisible } from '../domain/appeals';

// A16 appeals in PostgreSQL (MOD-09-API-08, P-0494; plan §4.3 rules 21–25; TRX-284). Appeals are
// filed by MOD-05's member route; this is the admin side. Every write is one audited admin
// transaction; reads use the plain admin pool (MOD-01 rule 37).

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Appeal scope (rule 15's form under `appeals.decide`): global, country, or the appeal queue. */
export const appealScopeSql = (scopes: readonly Scope[], adminId: string): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`u.country = ${scope.value}`);
        break;
      case 'queue':
        if (scope.value === APPEAL_QUEUE) {
          parts.push(sql`(c.claimed_by IS NULL OR c.claimed_by = ${adminId}::uuid)`);
        }
        break;
      case 'own':
        parts.push(sql`c.claimed_by = ${adminId}::uuid`);
        break;
      case 'city':
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

type Row = {
  id: string;
  public_ref: string;
  status: AppealDetailView['status'];
  user_id: string;
  nickname: string | null;
  country: string | null;
  erased: boolean;
  restriction_id: string | null;
  kind: 'restricted' | 'suspended' | 'banned' | null;
  starts_at: string | null;
  ends_at: string | null;
  lifted_at: string | null;
  restriction_action_id: string | null;
  moderation_action_id: string | null;
  original_action: string;
  original_reason: string;
  original_admin: string | null;
  original_admin_name: string | null;
  original_at: string;
  original_note: string | null;
  text: string;
  case_id: string | null;
  claimed_by: string | null;
  pending_approval_id: string | null;
  sla_due_at: string;
  overdue: boolean;
  claimed_at: string | null;
  created_at: string;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  member_message_key: string | null;
  evidence_count: number;
};

const columns = (slaHours: number) => sql`a.id, a.public_ref, a.status::text AS status, a.user_id,
  p.nickname, u.country::text AS country, COALESCE(u.deleted_at IS NOT NULL, false) AS erased,
  a.restriction_id, r.kind::text AS kind, ${iso(sql`r.starts_at`)} AS starts_at,
  ${iso(sql`r.ends_at`)} AS ends_at, ${iso(sql`r.lifted_at`)} AS lifted_at,
  r.action_id AS restriction_action_id, a.moderation_action_id,
  COALESCE(o.action::text, CASE r.kind WHEN 'restricted' THEN 'restrict'
                                       WHEN 'suspended' THEN 'suspend' ELSE 'ban' END)
    AS original_action,
  COALESCE(o.reason_code, r.reason_code) AS original_reason,
  o.admin_id AS original_admin, od.display_name AS original_admin_name,
  ${iso(sql`COALESCE(o.created_at, r.starts_at)`)} AS original_at, o.note AS original_note,
  a.text, a.case_id, c.claimed_by, c.pending_approval_id,
  ${iso(sql`COALESCE(c.sla_due_at, a.created_at + make_interval(hours => ${slaHours}))`)}
    AS sla_due_at,
  (a.status IN ('submitted', 'in_review')
   AND COALESCE(c.sla_due_at, a.created_at + make_interval(hours => ${slaHours})) < now())
    AS overdue,
  ${iso(sql`a.claimed_at`)} AS claimed_at, ${iso(sql`a.created_at`)} AS created_at,
  a.decided_by, dd.display_name AS decided_by_name, ${iso(sql`a.decided_at`)} AS decided_at,
  a.decision_note, a.member_message_key,
  (SELECT count(*)::int FROM appeal_evidence e WHERE e.appeal_id = a.id) AS evidence_count`;

const JOINS = sql`
  JOIN users u ON u.id = a.user_id
  LEFT JOIN profiles p ON p.user_id = a.user_id
  LEFT JOIN moderation_cases c ON c.id = a.case_id
  LEFT JOIN account_restrictions r ON r.id = a.restriction_id
  LEFT JOIN moderation_actions o ON o.id = COALESCE(r.action_id, a.moderation_action_id)
  LEFT JOIN admin_users od ON od.id = o.admin_id
  LEFT JOIN admin_users dd ON dd.id = a.decided_by`;

const ref = (id: string | null, name: string | null) =>
  id && name ? { admin_id: id, display_name: name } : null;

const toItem = (row: Row, adminId: string) => ({
  id: row.id,
  public_ref: row.public_ref,
  member: {
    user_id: row.user_id,
    nickname: row.nickname,
    country: row.country,
    erased: row.erased,
  },
  status: row.status,
  target:
    row.restriction_id && row.kind && row.starts_at
      ? {
          type: 'restriction' as const,
          restriction_id: row.restriction_id,
          kind: row.kind,
          starts_at: row.starts_at,
          ends_at: row.ends_at,
          lifted_at: row.lifted_at,
        }
      : { type: 'warning' as const, moderation_action_id: row.moderation_action_id! },
  original: {
    action: row.original_action as AppealDetailView['original']['action'],
    reason_code: row.original_reason,
    decided_by: ref(row.original_admin, row.original_admin_name),
    decided_at: row.original_at,
  },
  excerpt: row.text.slice(0, 200),
  case_id: row.case_id,
  sla_due_at: row.sla_due_at,
  overdue: row.overdue,
  claimed_at: row.claimed_at,
  // Rule 24: the original decider never decides the appeal.
  can_decide: row.original_admin !== adminId,
  created_at: row.created_at,
});

/**
 * The list. `appeals.sla_hours` is one number for every appeal, so "oldest due first" is the order
 * of `created_at`: the keyset pages on it.
 */
const appealList = defineKeysetList({
  list: 'admin.appeals',
  sorts: {
    'sla_due_at:asc': { column: appeals.createdAt, kind: 'timestamp', direction: 'asc' },
    'created_at:desc': { column: appeals.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: appeals.id,
});

const rowOf = async (
  tx: Tx | Database['db'],
  appealId: string,
  slaHours: number,
  lock: boolean,
): Promise<Row | undefined> => {
  const [row] = await tx.execute<Row>(sql`
    SELECT ${columns(slaHours)} FROM appeals a ${JOINS}
     WHERE a.id = ${appealId}::uuid ${lock ? sql`FOR UPDATE OF a` : sql``}`);
  return row;
};

/** The appeal if the actor may see it, else 404. */
const inScope = async (
  tx: Tx | Database['db'],
  actor: AppealActor,
  appealId: string,
  slaHours: number,
  lock = false,
): Promise<Row> => {
  const row = await rowOf(tx, appealId, slaHours, lock);
  if (
    !row ||
    !appealVisible(actor.scopes, { country: row.country, claimedBy: row.claimed_by }, actor.adminId)
  ) {
    throw new ProblemError('not_found');
  }
  return row;
};

const originalDecider = (): never => {
  throw new ProblemError('illegal_state', {
    cause: 'original_decider',
    detail: 'You made the original decision, so another admin decides the appeal.',
  });
};

const detailOf = async (
  tx: Tx | Database['db'],
  row: Row,
  adminId: string,
  historyItems: number,
): Promise<AppealDetailView> => {
  const history = await tx.execute<{
    id: string;
    action: AppealDetailView['original']['action'];
    reason_code: string;
    admin_id: string | null;
    display_name: string | null;
    expires_at: string | null;
    reverses_action_id: string | null;
    created_at: string;
  }>(sql`
    SELECT m.id, m.action::text AS action, m.reason_code, m.admin_id, ad.display_name,
           ${iso(sql`m.expires_at`)} AS expires_at, m.reverses_action_id,
           ${iso(sql`m.created_at`)} AS created_at
      FROM moderation_actions m LEFT JOIN admin_users ad ON ad.id = m.admin_id
     WHERE m.target_user_id = ${row.user_id}::uuid
     ORDER BY m.created_at DESC, m.id DESC LIMIT ${historyItems}`);
  return {
    ...toItem(row, adminId),
    text: row.text,
    original_note: row.original_note,
    history: history.map((h) => ({
      id: h.id,
      action: h.action,
      reason_code: h.reason_code,
      admin: ref(h.admin_id, h.display_name),
      expires_at: h.expires_at,
      reverses_action_id: h.reverses_action_id,
      created_at: h.created_at,
    })),
    evidence_count: row.evidence_count,
    decided_by: ref(row.decided_by, row.decided_by_name),
    decided_at: row.decided_at,
    decision_note: row.decision_note,
    member_message_key: row.member_message_key,
  };
};

/** N28 to the member: the appeal was decided (one per appeal). */
const notifyMember = (tx: Tx, row: Row) =>
  enqueueNotification(tx, {
    templateCode: 'N28',
    recipient: { kind: 'member', userId: row.user_id },
    dedupeKey: `appeal:${row.id}`,
  });

/**
 * The appeal's evidence for the console (P-0760, TRX-537). An appeal attaches only the member's
 * own `evidence` uploads (`ownEvidence`), which `media.process` cleans into `originals` and gives
 * no renditions, so they are signed there once processed. Anything else is signed as A13 signs it:
 * `review`, else `original`, in variants; never the raw upload.
 *
 * P-1043 (TRX-819; survey P-1040): anything else is signed only from a rendition whose key is in
 * the member's own `u/<user>/<media>/` layout, with a media type (`variantKeyOf`, the report
 * evidence path's check), so a stored key naming another member's object is never signed. The
 * asset's moderation status does not matter (coordinator ruling, 26 Dec 2026): a reviewer still
 * sees a photo its owner deleted or a moderator rejected or hid; one with no rendition yet has
 * nothing to sign. A frozen copy (P-1063, GAP-MOD09-101) is signed first when there is one.
 */
export const signedAppealMedia = (
  item: {
    media_id: string;
    user_id: string;
    kind: string;
    status: string;
    storage_key: string;
    mime_type?: string | null;
    variants: Record<string, { key?: unknown }> | null;
    frozen_state?: string | null;
    frozen_key?: string | null;
    frozen_mime?: string | null;
  },
  storage: Pick<ObjectStorage, 'presignDownload'> | undefined,
  seconds: number,
  /** P-1055 (TRX-831): evidence is signed with the evidence token; the media one without it. */
  evidenceStorage: Pick<ObjectStorage, 'presignDownload'> | undefined = storage,
) => {
  // P-1063 (GAP-MOD09-101): the frozen copy first, in `originals` with the evidence store, at the
  // same life and with the type it was copied as; it outlives the live upload.
  if (item.frozen_state === 'copied' && item.frozen_key && evidenceStorage) {
    const copy = evidenceStorage.presignDownload(
      { bucket: 'originals', key: item.frozen_key },
      { expiresInSeconds: seconds, ...linkHeaders(item.frozen_mime) },
    );
    return {
      media_id: item.media_id,
      url: copy.url,
      url_expires_at: copy.expiresAt.toISOString(),
      frozen: true,
    };
  }
  const none = { media_id: item.media_id, url: null, url_expires_at: null, frozen: false };
  if (item.kind === 'evidence') {
    if (!evidenceStorage) return none;
    const link = signEvidenceOriginal(
      evidenceStorage,
      {
        mediaId: item.media_id,
        userId: item.user_id,
        kind: item.kind,
        status: item.status,
        storageKey: item.storage_key,
        mimeType: item.mime_type ?? null,
      },
      seconds,
    );
    return link
      ? { media_id: item.media_id, url: link.url, url_expires_at: link.expires_at, frozen: false }
      : none;
  }
  if (!storage) return none;
  const rendition =
    variantKeyOf(item.variants?.review, item.user_id, item.media_id) ??
    variantKeyOf(item.variants?.original, item.user_id, item.media_id);
  if (!rendition) return none;
  const link = storage.presignDownload(
    { bucket: 'variants', key: rendition.key },
    { expiresInSeconds: seconds, responseContentType: rendition.mime },
  );
  return {
    media_id: item.media_id,
    url: link.url,
    url_expires_at: link.expiresAt.toISOString(),
    frozen: false,
  };
};

export interface AppealStoreDeps {
  database: Database;
  lift: LiftPort;
  credits: CreditPort;
  storage?: Pick<ObjectStorage, 'presignDownload'>;
  /** P-1055: the evidence token's store; `storage` signs evidence without it. */
  evidenceStorage?: Pick<ObjectStorage, 'presignDownload'>;
  /** Reads `storage.download_url_seconds` for an evidence link (P-0995); 300 s without it. */
  linkSeconds?: () => Promise<number>;
  /** `cases.history_items`, read per detail (P-1007); else 50. */
  historyItems?: () => number;
}

export const postgresAppealStore = (deps: AppealStoreDeps): AppealStore => {
  const { database } = deps;
  // P-1007: the A14 case detail's key, so both details show one history length.
  const history = () =>
    deps.historyItems?.() ?? CASE_HISTORY_SETTINGS['cases.history_items'].fallback;

  /** The appeal's case, made when the appeal has none (kind `appeal`, due at the appeal's SLA). */
  const caseOf = async (tx: Tx, row: Row, slaHours: number): Promise<string> => {
    if (row.case_id) return row.case_id;
    const [made] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    sla_due_at)
      VALUES ('appeal', ${row.user_id}::uuid, 'appeals', ${row.id}::uuid, ${row.country},
              ${row.created_at}::timestamptz + make_interval(hours => ${slaHours}))
      ON CONFLICT (kind, source_table, source_id) DO UPDATE SET updated_at = now()
      RETURNING id`);
    await tx.execute(
      sql`UPDATE appeals SET case_id = ${made!.id}::uuid WHERE id = ${row.id}::uuid`,
    );
    return made!.id;
  };

  return {
    async list(actor: AppealActor, query: AppealListQuery, slaHours: number): Promise<AppealPage> {
      const page = appealList.plan(query);
      const kind =
        query.sanction_kind === undefined
          ? sql``
          : query.sanction_kind === 'warning'
            ? sql`AND appeals.moderation_action_id IS NOT NULL`
            : sql`AND r.kind::text = ${query.sanction_kind}`;
      const rows = await database.db.execute<Row & { cursor_key: string }>(sql`
        SELECT ${columns(slaHours)}, ${page.key} AS cursor_key
          FROM appeals
          JOIN appeals a ON a.id = appeals.id
          ${JOINS}
         WHERE ${appealScopeSql(actor.scopes, actor.adminId)}
           ${query.status ? sql`AND a.status::text = ${query.status}` : sql``}
           ${kind}
           ${query.country ? sql`AND u.country = ${query.country}` : sql``}
           ${
             query.reason_code
               ? sql`AND COALESCE(o.reason_code, r.reason_code) = ${query.reason_code}`
               : sql``
           }
           ${page.where ? sql`AND ${page.where}` : sql``}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`);
      return page.toResponse([...rows], (row) => toItem(row, actor.adminId));
    },

    async detail(actor: AppealActor, appealId: string, slaHours: number) {
      // P-1042 (TRX-818; P-1040 R1, STD-11 THR-55): the detail shows the member, their appeal text
      // and their sanction history, so each open writes `member.view` for the member, in the
      // read's transaction, as the case detail does.
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await inScope(tx, actor, appealId, slaHours);
        const detail = await detailOf(tx, row, actor.adminId, history());
        await recordMemberView(audit, row.user_id);
        return detail;
      });
    },

    /** Rule 24 first; then the appeal's case is claimed and the appeal goes `in_review`. */
    claim(actor: AppealActor, appealId: string, slaHours: number, timeoutMinutes: number) {
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await inScope(tx, actor, appealId, slaHours, true);
        if (row.status !== 'submitted' && row.status !== 'in_review') {
          throw new ProblemError('illegal_state', { detail: 'This appeal is closed.' });
        }
        if (row.original_admin === actor.adminId) originalDecider();
        const caseId = await caseOf(tx, row, slaHours);
        const taken = await claimCases(tx, [caseId], actor.adminId, timeoutMinutes);
        if (taken.length === 0) throw new ProblemError('already_claimed');
        await tx.execute(sql`
          UPDATE appeals SET status = 'in_review', claimed_at = now()
           WHERE id = ${row.id}::uuid`);
        await audit({
          action: 'appeal.claim',
          targetType: 'appeal',
          targetId: row.id,
          before: { status: row.status },
          after: { status: 'in_review', case_id: caseId },
          plain: ['status', 'case_id'],
        });
        return detailOf(tx, (await rowOf(tx, row.id, slaHours, false))!, actor.adminId, history());
      });
    },

    /**
     * Rules 24–25. The caller's own claim; never the original decider. Uphold closes the appeal.
     * Overturn reverses the sanction: a warning by a reversing row (rule 21); a restriction or
     * suspension through MOD-05's lift with its owed paid days credited first; a ban through the
     * unban approval (202). The member gets N28 once the decision is final.
     */
    async decide(
      actor: AppealActor,
      appealId: string,
      input: AppealDecideInput,
      slaHours: number,
    ): Promise<AppealDecided> {
      // P-0650: a lift's follow-ups wait for this transaction's commit.
      let afterCommit: (() => Promise<void>) | undefined;
      const answer = await withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await inScope(tx, actor, appealId, slaHours, true);
        if (row.original_admin === actor.adminId) originalDecider();
        if (row.status !== 'in_review' || !row.case_id) {
          throw new ProblemError('illegal_state', { detail: 'Claim the appeal before deciding.' });
        }
        if (row.pending_approval_id) {
          throw new ProblemError('illegal_state', {
            cause: 'approval_pending',
            detail: 'An unban for this appeal is waiting for its second admin.',
          });
        }
        if (row.claimed_by !== actor.adminId) {
          if (row.claimed_by) throw new ProblemError('already_claimed');
          throw new ProblemError('illegal_state', { detail: 'Claim the appeal before deciding.' });
        }
        const close = async (status: 'upheld' | 'overturned', caseDecision: string) => {
          await tx.execute(sql`
            UPDATE appeals
               SET status = ${status}::appeal_status_t, decided_by = ${actor.adminId}::uuid,
                   decided_at = now(), decision_note = ${input.decision_note},
                   member_message_key = ${input.member_message_key}
             WHERE id = ${row.id}::uuid`);
          await decideCases(tx, [row.case_id!], caseDecision);
          await notifyMember(tx, row);
          await audit({
            action: status === 'upheld' ? 'appeal.uphold' : 'appeal.overturn',
            targetType: 'appeal',
            targetId: row.id,
            before: { status: row.status },
            after: { status, case_decision: caseDecision },
            plain: ['status', 'case_decision'],
          });
          return {
            kind: 'decided' as const,
            appeal: await detailOf(
              tx,
              (await rowOf(tx, row.id, slaHours, false))!,
              actor.adminId,
              history(),
            ),
          };
        };

        // Q4 (coordinator, 14 Dec 2026): an upheld appeal records `dismiss` on its case.
        if (input.decision === 'uphold') return close('upheld', 'dismiss');

        if (!row.restriction_id) {
          // A warning: a reversing row (rule 21); nothing else to lift (GAP-MOD09-59).
          await tx.execute(sql`
            INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id,
                                            target_type, target_id, action, reason_code, note,
                                            reverses_action_id)
            VALUES (${row.case_id}::uuid, 'admin', ${actor.adminId}::uuid, ${row.user_id}::uuid,
                    'moderation_action', ${row.moderation_action_id}::uuid, 'dismiss',
                    ${row.original_reason}, ${input.decision_note},
                    ${row.moderation_action_id}::uuid)`);
          return close('overturned', 'dismiss');
        }

        // A restriction, suspension or ban: the paid days it kept from the member first.
        const window = {
          memberId: row.user_id,
          restrictionId: row.restriction_id,
          startsAt: row.starts_at!,
          endsAt: row.lifted_at ?? new Date().toISOString(),
        };
        const days = await deps.credits.owedDays(tx, window);
        const lifted = await deps.lift.lift(
          tx,
          actor,
          {
            appealId: row.id,
            caseId: row.case_id,
            memberId: row.user_id,
            restrictionId: row.restriction_id,
            kind: row.kind!,
            reversesActionId: row.restriction_action_id,
            reason: input.reason,
            decisionNote: input.decision_note ?? null,
            memberMessageKey: input.member_message_key ?? null,
          },
          audit,
        );
        afterCommit = lifted.afterCommit;
        if (lifted.kind === 'pending_approval') {
          // The credit belongs to the unban's execution: booked now, a denied or expired approval
          // would leave it for a ban that stands. Until the unban carries it, a ban overturn that
          // owes paid days is refused, and the rollback withdraws the approval request too.
          if (days > 0) {
            throw new ProblemError(
              'dependency_unavailable',
              {
                detail:
                  'Paid days owed for an overturned ban are credited when the unban runs; that is not available yet.',
              },
              { expected: true },
            );
          }
          // Rule 25: a ban's overturn goes through the unban approval; the appeal waits for it.
          await tx.execute(sql`
            UPDATE moderation_cases SET pending_approval_id = ${lifted.approvalId}::uuid
             WHERE id = ${row.case_id}::uuid`);
          await audit({
            action: 'appeal.overturn',
            targetType: 'appeal',
            targetId: row.id,
            before: { status: row.status },
            after: { status: 'in_review', pending_approval_id: lifted.approvalId },
            plain: ['status', 'pending_approval_id'],
          });
          return {
            kind: 'pending_approval' as const,
            approvalId: lifted.approvalId,
            expiresAt: lifted.expiresAt,
          };
        }
        // Lifted in this transaction: its owed days are booked in it too, so a credit that fails
        // undoes the lift (strict while MOD-10's command is missing: 503 whenever days are owed).
        if (days > 0) {
          await deps.credits.credit(tx, { ...window, days, reason: 'suspension_overturned' });
          await audit({
            action: 'member.credit.create',
            targetType: 'users',
            targetId: row.user_id,
            after: { days, restriction_id: row.restriction_id },
            plain: ['days', 'restriction_id'],
          });
        }
        return close('overturned', row.kind === 'banned' ? 'unban' : 'lift_restriction');
      });
      await afterCommit?.();
      return answer;
    },

    /**
     * Frozen screenshots only, signed for `storage.download_url_seconds` (5 minutes unless an admin
     * lowers it, P-0995); every open writes `appeal.evidence.view`.
     */
    async evidence(
      actor: AppealActor,
      appealId: string,
      slaHours: number,
      idleMinutes: number,
    ): Promise<AppealEvidenceView> {
      const seconds = deps.linkSeconds ? await deps.linkSeconds() : DEFAULT_DOWNLOAD_URL_SECONDS;
      return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const row = await inScope(tx, actor, appealId, slaHours);
        const items = await tx.execute<{
          id: string;
          caption: string | null;
          media_id: string;
          user_id: string;
          kind: string;
          status: string;
          storage_key: string;
          mime_type: string;
          variants: Record<string, { key?: unknown }> | null;
          frozen_state: string | null;
          frozen_key: string | null;
          frozen_mime: string | null;
        }>(sql`
          SELECT e.id, e.caption, e.media_id::text AS media_id, m.user_id::text AS user_id,
                 e.frozen_state, e.frozen_key, e.frozen_mime,
                 m.kind::text AS kind,
                 CASE WHEN m.deleted_at IS NULL THEN m.status::text ELSE 'deleted' END AS status,
                 m.storage_key, m.mime_type, m.variants
            FROM appeal_evidence e JOIN media_assets m ON m.id = e.media_id
           WHERE e.appeal_id = ${row.id}::uuid ORDER BY e.created_at, e.id`);
        const [me] = await tx.execute<{ display_name: string }>(sql`
          SELECT display_name FROM admin_users WHERE id = ${actor.adminId}::uuid`);
        await audit({ action: 'appeal.evidence.view', targetType: 'appeal', targetId: row.id });
        return {
          appeal_id: row.id,
          items: items.map((item) => ({
            id: item.id,
            caption: item.caption,
            media: signedAppealMedia(
              item,
              deps.storage,
              seconds,
              deps.evidenceStorage ?? deps.storage,
            ),
          })),
          watermark: { display_name: me?.display_name ?? '', opened_at: new Date().toISOString() },
          idle_close_minutes: idleMinutes,
        };
      });
    },
  };
};

/** A04's count of this queue (P-0893): open and overdue, as its list counts them, in scope. */
export const appealQueueCounts = async (
  database: Database,
  actor: { adminId: string; scopes: readonly Scope[] },
  slaHours: number,
): Promise<{ open: number; overdue: number }> => {
  const [row] = await database.db.execute<{ open: number; overdue: number }>(sql`
    SELECT count(*)::int AS open,
           (count(*) FILTER (
              WHERE COALESCE(c.sla_due_at, a.created_at + make_interval(hours => ${slaHours})) < now()
           ))::int AS overdue
      FROM appeals a
      JOIN users u ON u.id = a.user_id
      LEFT JOIN moderation_cases c ON c.id = a.case_id
     WHERE a.status IN ('submitted', 'in_review')
       AND ${appealScopeSql(actor.scopes, actor.adminId)}`);
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};
