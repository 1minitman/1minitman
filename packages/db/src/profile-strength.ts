import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Profile strength (D14; TRX-069, GAP-MOD04-03; MOD-04-API-01, TRX-200), shared by the API (every
// profile write) and the worker (`media.process`, MOD-04-WRK-01): the pure scoring and its SQL.

/**
 * Profile strength scoring. The owner sets the weight of each element in
 * remote config `profile.strength_weights`; this file only scores them, as TRX-069 says:
 *
 * - `photos`: approved, visible photos ÷ min(3, the member's `media.photos_max`), so a Free member
 *   can reach 100%;
 * - `prompts`: live prompt answers ÷ 3;
 * - `specs`: the share of the option sets open to the member's plan that have an answer;
 * - `bio`, `voice_prompt` (at least one live voice answer), `vibes` and `languages`: all or nothing.
 *
 * `profile_strength` is the rounded sum, held to 0–100. The hint names the two missing elements
 * with the largest unearned weight.
 */

export const STRENGTH_ELEMENTS = [
  'photos',
  'bio',
  'prompts',
  'specs',
  'voice_prompt',
  'vibes',
  'languages',
] as const;
export type StrengthElement = (typeof STRENGTH_ELEMENTS)[number];
export type StrengthWeights = Record<StrengthElement, number>;

/** TRX-069's weights; used only when the config key cannot be read or is malformed. */
export const DEFAULT_STRENGTH_WEIGHTS: StrengthWeights = {
  photos: 40,
  bio: 15,
  prompts: 15,
  specs: 15,
  voice_prompt: 5,
  vibes: 5,
  languages: 5,
};

/** At most this many photos count towards `photos` (TRX-069). */
export const STRENGTH_PHOTO_TARGET = 3;
/** Live prompt answers that make `prompts` complete. */
export const STRENGTH_PROMPT_TARGET = 3;

export interface StrengthInputs {
  approvedPhotos: number;
  /** The member's `media.photos_max` entitlement. */
  photosMax: number;
  livePrompts: number;
  hasVoicePrompt: boolean;
  hasBio: boolean;
  vibes: number;
  languages: number;
  /** Option sets open to the member's plan, and how many of them have an answer. */
  openSpecSets: number;
  answeredSpecSets: number;
}

/** Each element's share earned, 0 to 1. */
export const strengthShares = (inputs: StrengthInputs): Record<StrengthElement, number> => {
  const ratio = (have: number, need: number) =>
    need <= 0 ? 0 : Math.min(1, Math.max(0, have / need));
  return {
    photos: ratio(inputs.approvedPhotos, Math.min(STRENGTH_PHOTO_TARGET, inputs.photosMax)),
    bio: inputs.hasBio ? 1 : 0,
    prompts: ratio(inputs.livePrompts, STRENGTH_PROMPT_TARGET),
    specs: ratio(inputs.answeredSpecSets, inputs.openSpecSets),
    voice_prompt: inputs.hasVoicePrompt ? 1 : 0,
    vibes: inputs.vibes > 0 ? 1 : 0,
    languages: inputs.languages > 0 ? 1 : 0,
  };
};

export interface Strength {
  score: number;
  /** The two missing elements with the largest unearned weight, largest first. */
  hint: StrengthElement[];
}

export const profileStrength = (inputs: StrengthInputs, weights: StrengthWeights): Strength => {
  const shares = strengthShares(inputs);
  const sum = STRENGTH_ELEMENTS.reduce(
    (total, element) => total + weights[element] * shares[element],
    0,
  );
  const score = Math.min(100, Math.max(0, Math.round(sum)));
  const hint = STRENGTH_ELEMENTS.map((element) => ({
    element,
    unearned: weights[element] * (1 - shares[element]),
  }))
    .filter((entry) => entry.unearned > 0)
    // Largest first; ties keep the order of STRENGTH_ELEMENTS (Array.prototype.sort is stable).
    .sort((a, b) => b.unearned - a.unearned)
    .slice(0, 2)
    .map((entry) => entry.element);
  return { score, hint };
};

/**
 * The config value as weights: every element a finite, non-negative number. Anything else falls
 * back to TRX-069's defaults whole, never a mix, so a half-edited key cannot skew the score.
 */
export const parseStrengthWeights = (value: unknown): StrengthWeights => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return DEFAULT_STRENGTH_WEIGHTS;
  const record = value as Record<string, unknown>;
  const parsed: Partial<StrengthWeights> = {};
  for (const element of STRENGTH_ELEMENTS) {
    const weight = record[element];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      return DEFAULT_STRENGTH_WEIGHTS;
    }
    parsed[element] = weight;
  }
  return parsed as StrengthWeights;
};

/** What profile strength needs to know about the member's plan. */
export interface StrengthPlan {
  photosMax: number;
  premiumSections: boolean;
}

/**
 * What TRX-069 scores, for one member. `specs`: the profile's option sets (`in_profile`) open to
 * the member's plan (a `premium_only` set only with `profile.premium_sections`), and how many of
 * them have an answer.
 */
export const readStrengthInputs = async (
  tx: Tx,
  memberId: string,
  plan: StrengthPlan,
): Promise<StrengthInputs> => {
  const [row] = await tx.execute<Record<string, unknown>>(sql`
    SELECT
      (SELECT count(*) FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
        WHERE pm.user_id = ${memberId}::uuid AND a.user_id = ${memberId}::uuid
          AND pm.kind = 'photo' AND pm.hidden_reason IS NULL
          AND a.status = 'active' AND a.moderation_status = 'approved' AND a.deleted_at IS NULL)
        AS approved_photos,
      (SELECT count(*) FROM prompt_answers
        WHERE user_id = ${memberId}::uuid AND removed_at IS NULL) AS live_prompts,
      EXISTS (SELECT 1 FROM prompt_answers
        WHERE user_id = ${memberId}::uuid AND removed_at IS NULL AND kind = 'voice')
        AS has_voice_prompt,
      (SELECT coalesce(btrim(bio), '') <> '' FROM profiles WHERE user_id = ${memberId}::uuid)
        AS has_bio,
      (SELECT count(*) FROM profile_vibes WHERE user_id = ${memberId}::uuid) AS vibes,
      (SELECT count(*) FROM profile_languages WHERE user_id = ${memberId}::uuid) AS languages,
      (SELECT count(*) FROM option_sets s
        WHERE s.in_profile AND (NOT s.premium_only OR ${plan.premiumSections})) AS open_spec_sets,
      (SELECT count(DISTINCT pa.set_key) FROM profile_answers pa JOIN option_sets s ON s.key = pa.set_key
        WHERE pa.user_id = ${memberId}::uuid AND s.in_profile
          AND (NOT s.premium_only OR ${plan.premiumSections})) AS answered_spec_sets`);
  return {
    approvedPhotos: Number(row?.approved_photos ?? 0),
    photosMax: plan.photosMax,
    livePrompts: Number(row?.live_prompts ?? 0),
    hasVoicePrompt: Boolean(row?.has_voice_prompt),
    hasBio: Boolean(row?.has_bio),
    vibes: Number(row?.vibes ?? 0),
    languages: Number(row?.languages ?? 0),
    openSpecSets: Number(row?.open_spec_sets ?? 0),
    answeredSpecSets: Number(row?.answered_spec_sets ?? 0),
  };
};

/** The owner's weights (`profile.strength_weights`), or TRX-069's when the key is unusable. */
export const readStrengthWeights = async (tx: Tx): Promise<StrengthWeights> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = 'profile.strength_weights'`);
  return parseStrengthWeights(row?.value);
};

/**
 * Stores a recomputed strength; the profile's version stays (it names the member's edits). The
 * member API may not write `profile_strength` itself (P-0459, TRX-251): the guarded definer
 * `set_profile_strength` stores it, for the member of the transaction only (or for the worker,
 * whose login passes the guard), from 0 to 100.
 */
export const writeStrength = async (tx: Tx, memberId: string, score: number): Promise<void> => {
  await tx.execute(sql`SELECT set_profile_strength(${memberId}::uuid, ${score}::smallint)`);
};

/**
 * Scores the member's profile from the stored rows and the owner's weights, and stores the
 * score, inside the caller's transaction.
 */
export const recomputeProfileStrength = async (
  tx: Tx,
  memberId: string,
  plan: StrengthPlan,
): Promise<Strength> => {
  const [inputs, weights] = await Promise.all([
    readStrengthInputs(tx, memberId, plan),
    readStrengthWeights(tx),
  ]);
  const strength = profileStrength(inputs, weights);
  await writeStrength(tx, memberId, strength.score);
  return strength;
};

/**
 * The plan facts from the member's role (`role_entitlements`), for callers with no entitlement
 * resolver (the worker). `media.photos_max` null (unlimited) or missing counts as the target of 3.
 */
export const strengthPlanOfRole = async (tx: Tx, memberId: string): Promise<StrengthPlan> => {
  const rows = await tx.execute<{ key: string; value: unknown }>(sql`
    SELECT re.entitlement_key AS key, re.value FROM role_entitlements re
      JOIN users u ON u.role = re.role
     WHERE u.id = ${memberId}::uuid
       AND re.entitlement_key IN ('media.photos_max', 'profile.premium_sections')`);
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const photosMax = values.get('media.photos_max');
  return {
    photosMax: typeof photosMax === 'number' ? photosMax : STRENGTH_PHOTO_TARGET,
    premiumSections: values.get('profile.premium_sections') === true,
  };
};
