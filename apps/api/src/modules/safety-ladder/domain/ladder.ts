import {
  SANCTION_CATEGORIES,
  SanctionsLadderSchema,
  type LadderStep,
  type SanctionCategory,
  type SanctionsLadder,
} from '@1minitman/contracts';

// The sanctions ladder as rules without a database (MOD-09-API-08, P-0494; plan §4.3 rules 26–27;
// [ADM A16]; TRX-284). The schema and its validator are #470's (`sanctions-ladder.ts`).

/** The `remote_config` key that holds the ladder. */
export const LADDER_KEY = 'safety.sanctions_ladder';

/**
 * The stored value without the seed's documentation members (`step_shape`, `reason_codes`): they
 * describe the shape and are not part of the ladder (GAP-MOD09-58). An approved write stores the
 * ladder alone, so they go with the first change.
 */
export const stripLadderDocs = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const { step_shape: _shape, reason_codes: _codes, ...ladder } = value as Record<string, unknown>;
  return ladder;
};

/** The stored ladder as the contract has it, or null when the stored value does not parse. */
export const parseStoredLadder = (value: unknown): SanctionsLadder | null => {
  const parsed = SanctionsLadderSchema.safeParse(stripLadderDocs(value));
  return parsed.success ? parsed.data : null;
};

export const isSanctionCategory = (value: string | null): value is SanctionCategory =>
  value !== null && (SANCTION_CATEGORIES as readonly string[]).includes(value);

/** What the ladder suggests for a member's next sanction in a category (rule 26). */
export interface LadderSuggestion {
  category: SanctionCategory;
  /** The member's earlier sanctions of the category inside its look-back, less reversed ones. */
  prior: number;
  step: LadderStep;
  ladderVersion: number;
}

/**
 * Rule 26: the next step is the one after the member's earlier sanctions in the category; past the
 * last step, the last step again. None when the category has no steps.
 */
export const suggestStep = (
  ladder: SanctionsLadder,
  category: SanctionCategory,
  prior: number,
): LadderSuggestion | null => {
  const { steps } = ladder.categories[category];
  if (steps.length === 0) return null;
  const step = steps[Math.min(prior, steps.length - 1)]!;
  return { category, prior, step, ladderVersion: ladder.version };
};

/** The sanction a decision would apply, as the ladder describes one. */
export interface DecidedStep {
  action: LadderStep['action'];
  durationHours?: number;
}

/**
 * Rule 26 (coordinator, 14 Dec 2026): a decision is off the ladder when its action or its
 * duration differs from the suggestion; the restriction scope may differ without a reason.
 */
export const offLadder = (suggestion: LadderSuggestion, decided: DecidedStep): boolean =>
  suggestion.step.action !== decided.action ||
  (suggestion.step.duration_hours ?? null) !== (decided.durationHours ?? null);
