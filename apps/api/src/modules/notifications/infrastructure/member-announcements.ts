import {
  MEMBER_ANNOUNCEMENT_LIMIT,
  type AnnouncementPlacement,
  type MemberAnnouncement,
} from '@1minitman/contracts';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';

// A member's in-app announcements (MOD-11-API-05c-b; D1 banner, D16 card; TRX-037, TRX-174;
// GAP-MOD11-04, -41, -46, -47). Every query runs as the member (`withMemberTx`), so the
// dismissals they read and write are their own by row-level security (migration 0031).

type Row = Record<string, unknown>;

export type DismissResult = 'dismissed' | 'not_found' | 'not_dismissible';

export interface MemberAnnouncements {
  /** GAP-MOD11-46: the ones this member sees at this placement now, at most 20. */
  list(memberId: string, placement: AnnouncementPlacement): Promise<MemberAnnouncement[]>;
  /** GAP-MOD11-47: dismisses one the member sees; a repeat is `dismissed` again. */
  dismiss(memberId: string, announcementId: string): Promise<DismissResult>;
}

/** Each element of the audience list `key` as text. */
const listOf = (key: string) => sql`(SELECT jsonb_array_elements_text(a.audience -> ${key}))`;

/**
 * GAP-MOD11-41: the member is `active`; the announcement is published and in its window; every
 * audience key present narrows (the broadcast audience without `active_within_days`, matched now).
 */
const VISIBLE: SQL = sql`u.status = 'active'
  AND a.status = 'published'
  AND a.starts_at <= now()
  AND (a.ends_at IS NULL OR a.ends_at > now())
  AND (NOT a.audience ? 'countries' OR u.country::text IN ${listOf('countries')})
  AND (NOT a.audience ? 'city_ids' OR EXISTS (
         SELECT 1 FROM profiles p WHERE p.user_id = u.id AND p.city_id::text IN ${listOf('city_ids')}))
  AND (NOT a.audience ? 'roles' OR u.role::text IN ${listOf('roles')})
  AND (NOT a.audience ? 'plans' OR u.plan::text IN ${listOf('plans')})
  AND (NOT a.audience ? 'locales' OR u.locale::text IN ${listOf('locales')})`;

/** Rule 14: the key's published text in the member's locale, else in `en`; null when neither. */
const text = (column: SQL) => sql`(SELECT s.value FROM i18n_strings s
  WHERE s.key = ${column} AND s.status = 'published' AND s.locale::text IN (u.locale::text, 'en')
  ORDER BY (s.locale::text = u.locale::text) DESC LIMIT 1)`;

const rows = async (tx: Tx, query: SQL): Promise<Row[]> =>
  (await tx.execute(query)) as unknown as Row[];

const iso = (value: unknown) =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

export const memberAnnouncementOut = (row: Row): MemberAnnouncement => ({
  id: row.id as string,
  title_key: row.title_key as string,
  title: (row.title as string | null) ?? null,
  body_key: row.body_key as string,
  body: (row.body as string | null) ?? null,
  cta_label_key: (row.cta_label_key as string | null) ?? null,
  cta_label: (row.cta_label as string | null) ?? null,
  cta_deep_link: (row.cta_deep_link as string | null) ?? null,
  placement: row.placement as MemberAnnouncement['placement'],
  dismissible: row.dismissible as boolean,
  priority: Number(row.priority),
  starts_at: iso(row.starts_at)!,
  ends_at: iso(row.ends_at),
});

export const createMemberAnnouncements = (database: Database): MemberAnnouncements => ({
  list: (memberId, placement) =>
    withMemberTx(database, memberId, async (tx) => {
      const found = await rows(
        tx,
        sql`SELECT a.id, a.title_key, ${text(sql`a.title_key`)} AS title,
                   a.body_key, ${text(sql`a.body_key`)} AS body,
                   a.cta_label_key,
                   CASE WHEN a.cta_label_key IS NULL THEN NULL
                        ELSE ${text(sql`a.cta_label_key`)} END AS cta_label,
                   a.cta_deep_link, a.placement, a.dismissible, a.priority, a.starts_at, a.ends_at
              FROM in_app_announcements a
              JOIN users u ON u.id = ${memberId}
             WHERE ${VISIBLE}
               AND ${placement} = ANY (a.placement)
               AND NOT EXISTS (SELECT 1 FROM announcement_dismissals d
                                WHERE d.announcement_id = a.id AND d.user_id = u.id)
             ORDER BY a.priority, a.starts_at DESC, a.id DESC
             LIMIT ${MEMBER_ANNOUNCEMENT_LIMIT}`,
      );
      return found.map(memberAnnouncementOut);
    }),

  dismiss: (memberId, announcementId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [seen] = await rows(
        tx,
        sql`SELECT a.dismissible FROM in_app_announcements a
              JOIN users u ON u.id = ${memberId}
             WHERE a.id = ${announcementId} AND ${VISIBLE}`,
      );
      if (!seen) return 'not_found';
      if (seen.dismissible !== true) return 'not_dismissible';
      await tx.execute(
        sql`INSERT INTO announcement_dismissals (user_id, announcement_id)
            VALUES (${memberId}, ${announcementId})
            ON CONFLICT (user_id, announcement_id) DO NOTHING`,
      );
      return 'dismissed';
    }),
});
