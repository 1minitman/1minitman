import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { OptionTarget } from '../domain/member-options';

type Row = Record<string, unknown>;

/** The active rows of each member catalogue, with the columns the item and search need. */
const QUERIES: Record<Exclude<OptionTarget['kind'], 'option-set'>, SQL> = {
  languages: sql`SELECT code, name_key, native_name, aliases, is_app_locale, popularity
                   FROM languages WHERE is_active`,
  industries: sql`SELECT id, slug, label_key, aliases FROM industries WHERE is_active`,
  'vibe-tags': sql`SELECT id, slug, category, label_key, aliases FROM vibe_tags WHERE is_active`,
  // A city has no is_active: every row is a place a member may pick (market status aside).
  cities: sql`SELECT id, name, ascii_name, country::text AS country, admin_area, market_status
                FROM cities`,
  // GAP-MOD09-10 (P-0753): whether a person reviews the reason within the hour.
  'report-reasons': sql`SELECT key, label_key, sort, human_within_1h FROM report_reasons WHERE is_active`,
  'message-effects': sql`SELECT key, label_key, animation_ref, plays_once, min_role::text AS min_role
                           FROM message_effects WHERE is_active`,
};

export interface OptionSetRow {
  key: string;
  label_key: string;
  question_key: string | null;
  multi_select: boolean;
  max_select: number | null;
  premium_only: boolean;
  can_be_dealbreaker: boolean;
  needs_consent: string | null;
}

export interface MemberOptionsSource {
  /** The active rows of a catalogue; for an option set, null when the set does not exist. */
  load(target: OptionTarget): Promise<{ rows: Row[]; set?: OptionSetRow } | null>;
}

/** Reads on the member login (`DATABASE_URL`); the catalogue tables have no row-level security. */
export const createMemberOptionsSource = (database: Database): MemberOptionsSource => ({
  async load(target) {
    if (target.kind !== 'option-set') {
      return { rows: (await database.db.execute(QUERIES[target.kind])) as unknown as Row[] };
    }
    const [set] = (await database.db.execute(sql`
      SELECT key, label_key, question_key, multi_select, max_select, premium_only,
             can_be_dealbreaker, needs_consent::text AS needs_consent
        FROM option_sets WHERE key = ${target.setKey}`)) as unknown as OptionSetRow[];
    if (!set) return null;
    const rows = (await database.db.execute(sql`
      SELECT id, key, label_key, sort, is_prefer_not_to_say
        FROM options WHERE set_key = ${target.setKey} AND is_active`)) as unknown as Row[];
    return { rows, set };
  },
});
