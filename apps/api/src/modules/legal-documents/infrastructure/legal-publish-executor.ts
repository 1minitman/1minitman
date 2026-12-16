import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { ProblemError } from '../../../platform/errors';
import { publishRefusal } from '../domain/legal';

// Publishing a legal version needs a second admin (MOD-16 plan §4.3 rule 3, [TR §7.1],
// [ADM App. A.7]; MOD-16-API-01, TRX-360). `legal.publish` is seeded with requires_approval and
// requires_reauth, so the route's guard asks for a fresh step-up and the route files a request
// with MOD-01's engine; the engine writes `legal.publish.request`, and on approval runs `execute`
// and writes `legal.publish`.
//
// - Target: the `legal_documents` row. Touched fields: its status and its entity tag (the
//   `updated_at` token), so any edit after the request refuses the approval (rule 34).
// - Rules 1, 4, 6, 7 and the `offer_terms` flag are checked when asked and again when approved
//   (`check`), on the row then.
// - The requester cannot approve (the engine, rule 32). Nor can the row's last editor: the
//   database's two-person rule (`content_workflow_guard()`: `approved_by <> updated_by`) would
//   refuse the change, so `barred` refuses them as a decider first (GAP-MOD16-16).
// - Execution walks the workflow the guard allows, draft → in review → approved → published,
//   in the approval's transaction: `approved_by` is the deciding admin, `published_by` the
//   requester, `published_at` is stamped by the guard. A `cookies` version also sets
//   `site_settings.consent.policy_version` (rule 23), in the same transaction.

export const LEGAL_PUBLISH_ACTION = 'legal.publish';
export const LEGAL_PUBLISH_PERMISSION = 'legal.publish';

const change = z.object({ status: z.literal('published') }).strict();
type PublishChange = z.infer<typeof change>;

const TOKEN = sql`((extract(epoch from updated_at) * 1000000)::bigint)::text`;

interface Locked {
  id: string;
  kind: string;
  locale: string;
  version: string;
  status: string;
  fallback_to_en: boolean;
  native_reviewed_at: string | null;
  counsel_review_ref: string | null;
  is_material_change: boolean;
  reaccept_from: string | null;
  updated_by: string | null;
  etag: string;
  now: string;
}

const lock = async (tx: Tx, id: string | null): Promise<Locked | undefined> => {
  if (id === null) return undefined;
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, kind::text AS kind, locale::text AS locale, version, status::text AS status,
           fallback_to_en, native_reviewed_at::text AS native_reviewed_at, counsel_review_ref,
           is_material_change, reaccept_from::text AS reaccept_from, updated_by::text AS updated_by,
           ${TOKEN} AS etag, now()::text AS now
      FROM legal_documents WHERE id = ${id}::uuid FOR UPDATE`)) as unknown as Locked[];
  return rows[0];
};

const date = (value: string | null): Date | null => (value === null ? null : new Date(value));

export const legalPublishExecutor: ApprovalExecutor<PublishChange> = {
  action: LEGAL_PUBLISH_ACTION,
  permissionKey: LEGAL_PUBLISH_PERMISSION,
  targetType: 'legal_documents',
  parse: (value) => change.safeParse(value).data ?? null,

  async current(tx, id) {
    const row = await lock(tx, id);
    return row ? { status: row.status, etag: row.etag } : null;
  },

  async check(tx, id) {
    const row = await lock(tx, id);
    if (!row) return null;
    const siblings = (await tx.execute(sql`
      SELECT locale::text AS locale FROM legal_documents
       WHERE kind = ${row.kind}::legal_doc_kind_t AND version = ${row.version}
         AND id <> ${row.id}::uuid`)) as unknown as { locale: string }[];
    const [flag] = (await tx.execute(sql`
      SELECT enabled FROM feature_flags WHERE key = 'offers.enabled'`)) as unknown as {
      enabled: boolean;
    }[];
    return publishRefusal(
      {
        kind: row.kind,
        locale: row.locale,
        status: row.status,
        fallbackToEn: row.fallback_to_en,
        nativeReviewedAt: date(row.native_reviewed_at),
        counselReviewRef: row.counsel_review_ref,
        isMaterialChange: row.is_material_change,
        reacceptFrom: date(row.reaccept_from),
      },
      siblings,
      { now: new Date(row.now), offersEnabled: flag?.enabled ?? false },
    );
  },

  /**
   * The row's last editor may ask, but not decide (GAP-MOD16-16). The engine asks `barred` of
   * the requester before the request exists and of a decider while it is open; an open
   * `legal.publish` request on the row from someone else tells the two apart.
   */
  async barred(tx, adminId, id) {
    if (id === null) return false;
    const rows = (await tx.execute(sql`
      SELECT 1 FROM legal_documents d
       WHERE d.id = ${id}::uuid AND d.updated_by = ${adminId}::uuid
         AND EXISTS (SELECT 1 FROM admin_approvals a
                      WHERE a.action = ${LEGAL_PUBLISH_ACTION} AND a.target_id = ${id}
                        AND a.status IN ('pending', 'failed') AND a.requested_by <> ${adminId}::uuid)`)) as unknown as unknown[];
    return rows.length > 0;
  },

  async execute(tx, { approvalId, targetId, requestedBy }) {
    const before = await lock(tx, targetId);
    if (!before) throw new Error(`legal document ${targetId} is gone`);
    const [decision] = (await tx.execute(sql`
      SELECT decided_by::text AS decided_by FROM admin_approvals WHERE id = ${approvalId}::uuid`)) as unknown as {
      decided_by: string;
    }[];
    const approver = decision?.decided_by;
    if (!approver) throw new Error(`approval ${approvalId} has no decider`);
    await tx.execute(sql`
      UPDATE legal_documents SET status = 'in_review' WHERE id = ${before.id}::uuid`);
    await tx.execute(sql`
      UPDATE legal_documents SET status = 'approved', approved_by = ${approver}::uuid
       WHERE id = ${before.id}::uuid`);
    const [after] = (await tx.execute(sql`
      UPDATE legal_documents SET status = 'published', published_by = ${requestedBy}::uuid
       WHERE id = ${before.id}::uuid
       RETURNING published_at::text AS published_at, approved_at::text AS approved_at`)) as unknown as {
      published_at: string;
      approved_at: string;
    }[];
    let policyVersion: string | undefined;
    if (before.kind === 'cookies') {
      // Rule 23: returning visitors are asked again ([WEB W03], [WEB §5.8]).
      const set = (await tx.execute(sql`
        UPDATE site_settings
           SET value = jsonb_set(value, '{policy_version}', to_jsonb(${before.version}::text))
         WHERE key = 'consent'
         RETURNING key`)) as unknown as unknown[];
      // The baseline seeds the row; without it the banner would never ask again, so the publish
      // is refused (the request is `failed` and can be retried once the row is back).
      if (set.length !== 1) throw new ProblemError('illegal_state');
      policyVersion = before.version;
    }
    return {
      before: { status: before.status, approved_by: null, published_by: null, published_at: null },
      after: {
        status: 'published',
        approved_by: approver,
        approved_at: after?.approved_at ?? null,
        published_by: requestedBy,
        published_at: after?.published_at ?? null,
        ...(policyVersion === undefined ? {} : { consent_policy_version: policyVersion }),
      },
      plain: [
        'status',
        'approved_by',
        'approved_at',
        'published_by',
        'published_at',
        'consent_policy_version',
      ],
    };
  },
};

/** Registers the legal publish executor with the MOD-01 engine; called once at start-up. */
export const registerLegalExecutors = (registry: ApprovalRegistry): void => {
  registry.register(legalPublishExecutor);
};
