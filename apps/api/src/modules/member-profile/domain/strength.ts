/**
 * Profile strength (D14; TRX-069, GAP-MOD04-03). The owner sets the weight of each element in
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
