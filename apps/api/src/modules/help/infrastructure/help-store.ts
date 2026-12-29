import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';

// Member help reads and vote (MOD-14-API-01, P-0540; MOD-14 plan §4.1, rules 1, 3; TRX-325).
//
// * Rule 1: an article is served from its live revision only: the publish snapshot that
//   `content_snapshot()` wrote and `live_revision_id` names (`content_revisions.data`), never the
//   row, which may hold an edit in review. Live means a live revision, not archived (archiving
//   clears it) and not past `unpublish_at`. A locale with no live article falls back to `en`,
//   marked `fallback`. The counters and the view count are the row's.
// * Audience (TRX-108; P-1201, TRX-975, 0345): members and visitors read member articles only, by
//   the row and its live snapshot (an older snapshot has no audience and is a member's), so a staff
//   article is never listed, found, read, voted on or named as related: it answers as a missing one.
// * Search (TRX-085 interim, coordinator 15 Dec 2026): accents are folded on both sides with
//   translate() (Yoruba and Igbo dotted letters, acute, grave and other marks, and their combining
//   forms), so `Ọ` matches `o`; it cannot use `idx_help_search`, so a page is capped at 20. The
//   `unaccent` follow-up (TRX-085 (a)) restores index use.
// * Rule 3: a vote goes through `cast_help_vote()` (0140), which keeps one vote per member or visit
//   and moves `helpful_yes` / `helpful_no` in the same transaction.

export type HelpLocale = 'en' | 'pcm' | 'fr';

export interface HelpCategory {
  key: string;
  title_key: string;
  icon: string;
  deep_link: string | null;
}

export interface HelpArticleSummary {
  slug: string;
  locale: HelpLocale;
  fallback: boolean;
  category_key: string;
  title: string;
  summary: string | null;
  is_popular: boolean;
  last_reviewed_at: string | null;
}

export interface HelpArticle extends HelpArticleSummary {
  /** The served row's id (P-1215, TRX-989): a support ticket opened from it carries it. */
  id: string;
  steps: unknown[];
  body_md: string | null;
  cta_label_key: string | null;
  cta_deep_link: string | null;
  related: string[];
  applies_to_plans: ('free' | 'premium' | 'gold')[];
  platforms: ('ios' | 'android' | 'all')[];
  rating?: { helpful_yes: number; helpful_no: number };
}

export interface HelpListFilter {
  locale: HelpLocale;
  words: string[];
  categoryKey?: string;
  popular?: boolean;
  /** The last slug of the previous page. */
  after?: { slug: string };
}

export interface HelpStore {
  categories(): Promise<HelpCategory[]>;
  /** At most `limit` + 1 rows, the last telling whether a next page exists. */
  list(filter: HelpListFilter, limit: number): Promise<(HelpArticleSummary & { id: string })[]>;
  /** The article, counting the view; null when no live article has the slug. */
  get(slug: string, locale: HelpLocale): Promise<HelpArticle | null>;
  /** False when no live article has the slug. */
  vote(
    voter: { memberId: string } | { visitHash: Uint8Array },
    slug: string,
    locale: HelpLocale,
    answer: { helpful: boolean; openedChat: boolean },
  ): Promise<boolean>;
}

/** Each base letter with the accented forms folded to it (lower case; `lower()` runs first). */
const FOLDS: Record<string, string> = {
  a: 'áàâäãåāǎ',
  e: 'éèêëēěẹ',
  i: 'íìîïīǐị',
  o: 'óòôöõōǒọ',
  u: 'úùûüūǔụ',
  n: 'ñńǹ',
  c: 'ç',
  s: 'ṣ',
};
const PAIRS = Object.entries(FOLDS).flatMap(([base, forms]) =>
  [...forms].map((form) => [form, base] as const),
);
/** Combining marks (grave, acute, circumflex, macron, diaeresis, caron, dot below): deleted. */
const COMBINING = '\u0300\u0301\u0302\u0304\u0308\u030c\u0323';
/** translate()'s two lists: a character past the end of the second is deleted. */
export const FOLD_FROM = PAIRS.map(([form]) => form).join('') + COMBINING;
export const FOLD_TO = PAIRS.map(([, base]) => base).join('');

/** `text` lower-cased with its accents folded, in SQL. */
const fold = (text: SQL) => sql`translate(lower(${text}), ${FOLD_FROM}, ${FOLD_TO})`;

/** A word for LIKE: its wildcards escaped. */
const likeWord = (word: string) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const iso = (column: SQL) =>
  sql`to_char((${column})::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** A member article (P-1201): the row and its live snapshot `r` both say so. */
const MEMBER_ONLY = sql`a.audience = 'member' AND coalesce(r.data ->> 'audience', 'member') = 'member'`;

/** The live member article rows of a locale and `en`, one per slug, the locale's first. */
const picked = (locale: HelpLocale, slug?: string) => sql`
  SELECT DISTINCT ON (a.slug)
         a.id, a.slug, a.locale::text AS locale, a.helpful_yes, a.helpful_no, r.data
    FROM help_articles a
    JOIN content_revisions r ON r.id = a.live_revision_id
   WHERE a.status <> 'archived'
     AND (a.unpublish_at IS NULL OR a.unpublish_at > now())
     AND ${MEMBER_ONLY}
     AND a.locale IN (${locale}, 'en')
     ${slug ? sql`AND a.slug = ${slug}` : sql``}
   ORDER BY a.slug, (a.locale = ${locale}) DESC`;

const SUMMARY = (locale: HelpLocale) => sql`
  p.id::text AS id, p.slug, p.locale, (p.locale <> ${locale}) AS fallback, c.key AS category_key,
  p.data ->> 'title' AS title, p.data ->> 'summary' AS summary,
  COALESCE((p.data ->> 'is_popular')::boolean, false) AS is_popular,
  ${iso(sql`p.data ->> 'last_reviewed_at'`)} AS last_reviewed_at`;

export const postgresHelpStore = (database: Database): HelpStore => ({
  async categories() {
    return (await database.db.execute(sql`
      SELECT key, title_key, icon, deep_link FROM help_categories
       WHERE is_active ORDER BY sort, id`)) as unknown as HelpCategory[];
  },

  async list({ locale, words, categoryKey, popular, after }, limit) {
    const text = fold(
      sql`coalesce(p.data ->> 'title', '') || ' ' || coalesce(p.data ->> 'summary', '') || ' ' || coalesce(p.data ->> 'body_md', '')`,
    );
    const matches = words.map((word) => sql`AND ${text} LIKE ${fold(sql`${likeWord(word)}`)}`);
    return (await database.db.execute(sql`
      SELECT ${SUMMARY(locale)}
        FROM (${picked(locale)}) p
        JOIN help_categories c ON c.id = (p.data ->> 'category_id')::smallint AND c.is_active
       WHERE TRUE
         ${categoryKey ? sql`AND c.key = ${categoryKey}` : sql``}
         ${popular === undefined ? sql`` : sql`AND COALESCE((p.data ->> 'is_popular')::boolean, false) = ${popular}`}
         ${after ? sql`AND p.slug > ${after.slug}` : sql``}
         ${sql.join(matches, sql` `)}
       ORDER BY p.slug
       LIMIT ${limit + 1}`)) as unknown as (HelpArticleSummary & { id: string })[];
  },

  async get(slug, locale) {
    const [row] = (await database.db.execute(sql`
      SELECT ${SUMMARY(locale)}, p.helpful_yes::int AS helpful_yes, p.helpful_no::int AS helpful_no,
             COALESCE(p.data -> 'steps', '[]'::jsonb) AS steps, p.data ->> 'body_md' AS body_md,
             p.data ->> 'cta_label_key' AS cta_label_key, p.data ->> 'cta_deep_link' AS cta_deep_link,
             COALESCE(p.data -> 'applies_to_plans', '[]'::jsonb) AS applies_to_plans,
             COALESCE(p.data -> 'platforms', '["all"]'::jsonb) AS platforms,
             ARRAY(SELECT DISTINCT a.slug FROM help_articles a
                      JOIN content_revisions r ON r.id = a.live_revision_id
                    WHERE a.id IN (SELECT jsonb_array_elements_text(COALESCE(p.data -> 'related_ids', '[]'::jsonb))::uuid)
                      AND a.status <> 'archived'
                      AND (a.unpublish_at IS NULL OR a.unpublish_at > now())
                      AND ${MEMBER_ONLY}
                    ORDER BY a.slug) AS related,
             (SELECT (rc.value #>> '{}')::int FROM remote_config rc
               WHERE rc.key = 'help.min_votes_for_rate') AS min_votes
        FROM (${picked(locale, slug)}) p
        JOIN help_categories c ON c.id = (p.data ->> 'category_id')::smallint`)) as unknown as (HelpArticle & {
      id: string;
      helpful_yes: number;
      helpful_no: number;
      min_votes: number | null;
    })[];
    if (!row) return null;
    await database.db.execute(
      sql`UPDATE help_articles SET view_count = view_count + 1 WHERE id = ${row.id}::uuid`,
    );
    const { helpful_yes, helpful_no, min_votes, ...article } = row;
    // GAP-MOD14-21: with the key unset no rating is shown; below it neither.
    return min_votes !== null && helpful_yes + helpful_no >= min_votes
      ? { ...article, rating: { helpful_yes, helpful_no } }
      : article;
  },

  async vote(voter, slug, locale, { helpful, openedChat }) {
    const cast = async (tx: Tx | Database['db'], hash: Uint8Array | null) => {
      const [article] = (await tx.execute(
        sql`SELECT p.id::text AS id FROM (${picked(locale, slug)}) p`,
      )) as unknown as { id: string }[];
      if (!article) return false;
      await tx.execute(sql`
        SELECT cast_help_vote(${article.id}::uuid, ${helpful}, ${openedChat},
                              ${hash ? Buffer.from(hash) : null}::bytea)`);
      return true;
    };
    if ('memberId' in voter) return withMemberTx(database, voter.memberId, (tx) => cast(tx, null));
    return database.db.transaction((tx) => cast(tx, voter.visitHash));
  },
});
