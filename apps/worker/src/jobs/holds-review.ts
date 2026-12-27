import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

// `holds.review` (MOD-16-WRK-03, P-0705; TRX-483; MOD-16 plan §4.2: "notifies the owner of each
// hold at review_at"; 1MM-DB-06 §7; coordinator ruling of 21 Dec 2026). Daily (migration 0216).
// For each hold still protecting (pending approval or live) whose review date has passed, one
// `admin_notifications` row goes to the admin who asked for it and to every active holder of
// `privacy.legal_holds` ("the owner" is not defined in the sources; the requester may have left).
// Each review date notifies once: the notice is deduplicated on the hold and its review date.
// The notice names the hold (LH-n) and links to it; it never carries the subject's data. Counts
// only in the log.

export const HOLD_REVIEW_NOTICE = 'privacy.legal_hold_review_due';
const PERMISSION = 'privacy.legal_holds';
/** The hold's link without its id; the statement appends each hold's id. */
const HOLD_LINK_PREFIX = ADMIN_NOTICE_LINKS.legalHold('');

/** Every due hold's notices, in one statement; answers how many notices were written. */
export const runHoldsReview = async (database: Database): Promise<number> => {
  const written = (await database.db.execute(sql`
    WITH due AS (
      SELECT h.id, h.public_ref, h.requested_by, h.review_at
        FROM legal_holds h
       WHERE h.status IN ('pending_approval', 'live') AND h.review_at <= now()),
    officers AS (
      SELECT DISTINCT u.id AS admin_id
        FROM admin_users u
        JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                AND (ur.expires_at IS NULL OR ur.expires_at > now())
        JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
        JOIN admin_role_permissions rp ON rp.role_id = r.id AND rp.permission_key = ${PERMISSION}
       WHERE u.status = 'active'),
    recipients AS (
      SELECT d.id, d.public_ref, d.review_at, o.admin_id FROM due d CROSS JOIN officers o
      UNION
      SELECT d.id, d.public_ref, d.review_at, d.requested_by
        FROM due d JOIN admin_users u ON u.id = d.requested_by AND u.status = 'active')
    INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
    SELECT r.admin_id, ${HOLD_REVIEW_NOTICE}, 2,
           'Legal hold ' || r.public_ref || ' is due for review',
           ${HOLD_LINK_PREFIX}::text || r.id::text,
           ${HOLD_REVIEW_NOTICE} || ':' || r.id::text || ':' ||
             (extract(epoch FROM r.review_at)::bigint)::text
      FROM recipients r
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING 1`)) as unknown as unknown[];
  return written.length;
};

export const holdsReview = defineJob({
  name: 'holds.review',
  async handle(_payload, { database, logger }) {
    const notices = await runHoldsReview(database);
    if (notices > 0) logger.info('legal holds due for review', { notices });
  },
});
