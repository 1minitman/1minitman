import {
  dealbreakerMatchCountSql,
  recomputeProfileStrength,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { StrengthPlan } from '../application/ports';
import type { CountQuery, PreferencesStore } from '../application/preferences-ports';
import type { Catalogue, CatalogueSet, SetWrite } from '../domain/options';
import type { PreferencesDocument, PreferencesWrite } from '../domain/preferences';
import { recordUpgradeSteps } from './profile-store';

// PostgreSQL side of answers, preferences and the pool count (MOD-04-API-02, P-0385). Every
// function runs inside the caller's member transaction (`withMemberTx`); the answer and preference
// tables have no row-level policy, so each query names the member's id itself. `profiles` is under
// `profiles_read`, which already hides hidden profiles and blocked pairs from the member.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

/** The answer sets and their active options, by key. */
export const readCatalogue = async (tx: Tx): Promise<Catalogue> => {
  const sets = await rows<{
    key: string;
    label_key: string;
    question_key: string | null;
    sort: number;
    in_profile: boolean;
    in_preferences: boolean;
    multi_select: boolean;
    max_select: number | null;
    needs_consent: string | null;
    premium_only: boolean;
    can_be_dealbreaker: boolean;
  }>(
    tx,
    sql`SELECT key, label_key, question_key, sort, in_profile, in_preferences, multi_select, max_select,
               needs_consent::text AS needs_consent, premium_only, can_be_dealbreaker
          FROM option_sets`,
  );
  const options = await rows<{ id: number; set_key: string; key: string; prefer: boolean }>(
    tx,
    sql`SELECT id, set_key, key, is_prefer_not_to_say AS prefer FROM options WHERE is_active`,
  );
  const bySet = new Map<string, Map<string, { id: number; preferNotToSay: boolean }>>();
  for (const option of options) {
    const set =
      bySet.get(option.set_key) ?? new Map<string, { id: number; preferNotToSay: boolean }>();
    set.set(option.key, { id: Number(option.id), preferNotToSay: option.prefer });
    bySet.set(option.set_key, set);
  }
  return new Map(
    sets.map((set): [string, CatalogueSet] => [
      set.key,
      {
        key: set.key,
        labelKey: set.label_key,
        questionKey: set.question_key,
        sort: Number(set.sort),
        inProfile: set.in_profile,
        inPreferences: set.in_preferences,
        multiSelect: set.multi_select,
        maxSelect: set.max_select === null ? null : Number(set.max_select),
        needsConsent: set.needs_consent,
        premiumOnly: set.premium_only,
        canBeDealbreaker: set.can_be_dealbreaker,
        options: bySet.get(set.key) ?? new Map(),
      },
    ]),
  );
};

/** Whether the member is verified, and the consent kinds whose latest record is a grant. */
export const readWriter = async (tx: Tx, memberId: string) => {
  const [user] = await rows<{ is_verified: boolean }>(
    tx,
    sql`SELECT is_verified FROM users WHERE id = ${memberId}::uuid`,
  );
  const consents = await rows<{ kind: string }>(
    tx,
    sql`SELECT kind::text AS kind FROM (
          SELECT DISTINCT ON (kind) kind, action FROM consent_records
           WHERE user_id = ${memberId}::uuid ORDER BY kind, created_at DESC, id DESC
        ) latest WHERE action = 'granted'`,
  );
  return {
    verified: user?.is_verified === true,
    consents: new Set(consents.map((row) => row.kind)),
  };
};

export const knownLanguages = async (tx: Tx, codes: readonly string[]) => {
  if (codes.length === 0) return new Set<string>();
  const found = await rows<{ code: string }>(
    tx,
    sql`SELECT code FROM languages WHERE code = ANY(${`{${codes.join(',')}}`}::text[])`,
  );
  return new Set(found.map((row) => row.code));
};

/** The same option ids, ignoring order and repeats. */
const sameIds = (stored: readonly number[], wanted: readonly number[]) => {
  const held = new Set(stored);
  const next = new Set(wanted);
  return held.size === next.size && [...next].every((id) => held.has(id));
};

/**
 * Replaces the named sets' answers (an empty list clears the set). A set whose options are
 * unchanged is left alone, so its rows keep their `created_at`: the match view's shared
 * consent-gated specs (migration 0123, TRX-306) hold only while the member's answer in the set is
 * older than the match, and a client that re-sends every answer on each save must not hide them.
 */
export const replaceAnswers = async (tx: Tx, memberId: string, writes: readonly SetWrite[]) => {
  for (const write of writes) {
    const [held] = await rows<{ ids: number[] | null }>(
      tx,
      sql`SELECT array_agg(option_id) AS ids FROM profile_answers
           WHERE user_id = ${memberId}::uuid AND set_key = ${write.setKey}`,
    );
    if (sameIds((held?.ids ?? []).map(Number), write.optionIds)) continue;
    await tx.execute(sql`
      DELETE FROM profile_answers WHERE user_id = ${memberId}::uuid AND set_key = ${write.setKey}`);
    for (const optionId of write.optionIds) {
      await tx.execute(sql`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        VALUES (${memberId}::uuid, ${optionId}, ${write.setKey})`);
    }
  }
};

/** `profiles.profile_strength`, as the last recompute stored it (0 without a profile row). */
export const readStoredStrength = async (tx: Tx, memberId: string): Promise<number> => {
  const [row] = await rows<{ strength: number | string | null }>(
    tx,
    sql`SELECT profile_strength AS strength FROM profiles WHERE user_id = ${memberId}::uuid`,
  );
  return Number(row?.strength ?? 0);
};

/** Every answered set with its option keys, in the catalogue's order. */
export const readAnswers = async (tx: Tx, memberId: string) => {
  const found = await rows<{ set_key: string; keys: string[] }>(
    tx,
    sql`SELECT a.set_key, array_agg(o.key ORDER BY o.sort, o.key) AS keys
          FROM profile_answers a JOIN options o ON o.id = a.option_id
         WHERE a.user_id = ${memberId}::uuid
         GROUP BY a.set_key ORDER BY a.set_key`,
  );
  return Object.fromEntries(found.map((row) => [row.set_key, row.keys]));
};

const arrayLiteral = (values: readonly string[]) => `{${values.join(',')}}`;

/** Replaces the whole preferences document: the row, the "open to" options, deal-breakers, languages. */
export const writePreferences = async (tx: Tx, memberId: string, write: PreferencesWrite) => {
  const c = write.core;
  await tx.execute(sql`
    INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
      intentions, verified_only, active_this_week, include_international, open_to_long_distance,
      open_to_relocating, open_when_travelling, updated_at)
    VALUES (${memberId}::uuid, ${c.show_me}::interest_t, ${c.age_min}, ${c.age_max},
      ${c.max_distance_km}, ${arrayLiteral(c.intentions)}::intention_t[], ${c.verified_only},
      ${c.active_this_week}, ${c.include_international}, ${c.open_to_long_distance},
      ${c.open_to_relocating}, ${c.open_when_travelling}, now())
    ON CONFLICT (user_id) DO UPDATE SET
      show_me = EXCLUDED.show_me, age_min = EXCLUDED.age_min, age_max = EXCLUDED.age_max,
      max_distance_km = EXCLUDED.max_distance_km, intentions = EXCLUDED.intentions,
      verified_only = EXCLUDED.verified_only, active_this_week = EXCLUDED.active_this_week,
      include_international = EXCLUDED.include_international,
      open_to_long_distance = EXCLUDED.open_to_long_distance,
      open_to_relocating = EXCLUDED.open_to_relocating,
      open_when_travelling = EXCLUDED.open_when_travelling, updated_at = now()`);
  await tx.execute(sql`DELETE FROM partner_preference_options WHERE user_id = ${memberId}::uuid`);
  for (const option of write.options) {
    for (const optionId of option.optionIds) {
      await tx.execute(sql`
        INSERT INTO partner_preference_options (user_id, option_id, set_key)
        VALUES (${memberId}::uuid, ${optionId}, ${option.setKey})`);
    }
  }
  await tx.execute(sql`DELETE FROM partner_preference_sections WHERE user_id = ${memberId}::uuid`);
  for (const setKey of write.dealbreakers) {
    await tx.execute(sql`
      INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
      VALUES (${memberId}::uuid, ${setKey}, true)`);
  }
  await tx.execute(sql`DELETE FROM partner_preference_languages WHERE user_id = ${memberId}::uuid`);
  for (const code of write.languages) {
    await tx.execute(sql`
      INSERT INTO partner_preference_languages (user_id, language_code)
      VALUES (${memberId}::uuid, ${code})`);
  }
};

/** The saved preferences document, or null when the member never saved one. */
export const readPreferences = async (
  tx: Tx,
  memberId: string,
): Promise<PreferencesDocument | null> => {
  const [row] = await rows<Record<string, unknown>>(
    tx,
    sql`SELECT show_me::text AS show_me, age_min, age_max, max_distance_km,
               intentions::text[] AS intentions, verified_only, active_this_week,
               include_international, open_to_long_distance, open_to_relocating,
               open_when_travelling
          FROM partner_preferences WHERE user_id = ${memberId}::uuid`,
  );
  if (!row) return null;
  const options = await rows<{ set_key: string; keys: string[] }>(
    tx,
    sql`SELECT p.set_key, array_agg(o.key ORDER BY o.sort, o.key) AS keys
          FROM partner_preference_options p JOIN options o ON o.id = p.option_id
         WHERE p.user_id = ${memberId}::uuid GROUP BY p.set_key ORDER BY p.set_key`,
  );
  const sections = await rows<{ set_key: string }>(
    tx,
    sql`SELECT set_key FROM partner_preference_sections
         WHERE user_id = ${memberId}::uuid AND is_dealbreaker ORDER BY set_key`,
  );
  const languages = await rows<{ language_code: string }>(
    tx,
    sql`SELECT language_code FROM partner_preference_languages
         WHERE user_id = ${memberId}::uuid ORDER BY language_code`,
  );
  return {
    ...(row as unknown as Omit<PreferencesDocument, 'options' | 'dealbreakers' | 'languages'>),
    age_min: Number(row.age_min),
    age_max: Number(row.age_max),
    max_distance_km: Number(row.max_distance_km),
    options: Object.fromEntries(options.map((o) => [o.set_key, o.keys])),
    dealbreakers: sections.map((s) => s.set_key),
    languages: languages.map((l) => l.language_code),
  };
};

/** The option ids of each deal-breaker set, from the saved "open to" options. */
export const dealbreakerOptions = async (tx: Tx, memberId: string) => {
  const found = await rows<{ set_key: string; ids: number[] }>(
    tx,
    sql`SELECT s.set_key, array_agg(p.option_id) AS ids
          FROM partner_preference_sections s
          JOIN partner_preference_options p ON p.user_id = s.user_id AND p.set_key = s.set_key
         WHERE s.user_id = ${memberId}::uuid AND s.is_dealbreaker
         GROUP BY s.set_key`,
  );
  return found.map((row) => ({ setKey: row.set_key, ids: row.ids.map(Number) }));
};

const GENDER_OF_SHOW_ME = { men: ['man'], women: ['woman'], both: ['man', 'woman'] } as const;

/** The smallest distance band (km): the deck and the count never search a smaller radius. */
const MIN_RADIUS_KM = 2;

/**
 * The members the saved preferences match (TRX-202), counted up to `limit`. Hard filters only:
 * not the member, no block either way, active and shown (not hidden, not incognito), the
 * candidate's gender in `show_me` and the member's gender in the candidate's `interested_in`,
 * the candidate's age in range, an intention in common, verified and active-this-week when asked,
 * the member's country unless international applies, within the distance of the member's point
 * (or in the member's city without one) unless international applies, and every deal-breaker
 * met by the candidate's own answer, a sensitive one only under a current consent (TRX-208).
 */
export const countMatches = async (tx: Tx, memberId: string, query: CountQuery) => {
  const p = query.preferences;
  const genders = arrayLiteral(GENDER_OF_SHOW_ME[p.show_me]);
  const intentions = arrayLiteral(p.intentions);
  // Deal-breakers apply only when the member may use them (the caller passes the saved sets, or
  // none). Other members' answers in a consent-gated set (faith, genotype) are not readable here
  // (migration 0077, TRX-252), so each candidate is checked by dealbreaker_match_count(), a guarded
  // definer that applies every saved deal-breaker, a sensitive one only under the candidate's
  // current consent (TRX-208), and returns a count, never an answer.
  const dealbreakers =
    query.dealbreakers.length > 0
      ? sql`AND ${dealbreakerMatchCountSql(sql`me.user_id`, sql`ARRAY[c.user_id]`)} = 1`
      : sql``;
  // P-1032 (TRX-808, MOD-07 rule 15): never below the smallest distance band, as
  // discovery_candidates() (migration 0301); the saved value is left as it is.
  const radiusKm = Math.max(p.max_distance_km, MIN_RADIUS_KM);
  const place = query.international
    ? sql``
    : sql`AND c.country IS NOT DISTINCT FROM me.country
          AND CASE WHEN me.location IS NOT NULL
                   THEN c.location IS NOT NULL
                        AND ST_DWithin(c.location, me.location, ${radiusKm * 1000})
                   ELSE c.city_id IS NOT NULL AND c.city_id = me.city_id END`;
  const [row] = await rows<{ n: number }>(
    tx,
    sql`WITH me AS (
          SELECT p.user_id, p.gender, p.location, p.city_id, p.country
            FROM profiles p WHERE p.user_id = ${memberId}::uuid
        )
        SELECT count(*)::int AS n FROM (
          SELECT 1
            FROM me, profiles c JOIN users cu ON cu.id = c.user_id
           WHERE c.user_id <> me.user_id
             AND cu.status = 'active' AND NOT c.is_hidden AND c.paused_at IS NULL
             AND NOT c.incognito
             AND NOT is_blocked_pair(me.user_id, c.user_id)
             AND c.gender::text = ANY(${genders}::text[])
             AND (c.interested_in = 'both'
                  OR c.interested_in::text = CASE me.gender::text WHEN 'man' THEN 'men' ELSE 'women' END)
             AND extract(year FROM age(current_date, c.birth_date)) BETWEEN ${p.age_min} AND ${p.age_max}
             AND c.intention::text = ANY(${intentions}::text[])
             AND (${!p.verified_only} OR cu.is_verified)
             AND (${!p.active_this_week} OR cu.last_active_at >= now() - interval '7 days')
             ${place}
             ${dealbreakers}
           LIMIT ${query.limit}
        ) matched`,
  );
  return Number(row?.n ?? 0);
};

/** The store over the member database (`withMemberTx`). */
export const postgresPreferencesStore = (database: Database): PreferencesStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) =>
      run({
        catalogue: () => readCatalogue(tx),
        writer: () => readWriter(tx, memberId),
        knownLanguages: (codes) => knownLanguages(tx, codes),
        replaceAnswers: (writes) => replaceAnswers(tx, memberId, writes),
        answers: () => readAnswers(tx, memberId),
        storedStrength: () => readStoredStrength(tx, memberId),
        writePreferences: (write) => writePreferences(tx, memberId, write),
        completeUpgradeSteps: (steps) => recordUpgradeSteps(tx, memberId, steps),
        preferences: () => readPreferences(tx, memberId),
        dealbreakerOptions: () => dealbreakerOptions(tx, memberId),
        countMatches: (query) => countMatches(tx, memberId, query),
        recomputeStrength: (plan: StrengthPlan) => recomputeProfileStrength(tx, memberId, plan),
      }),
    ),
});
