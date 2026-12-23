import type { Catalogue } from './options';

/*
 * The upgrade flows' steps a profile write completes (P-0877, TRX-652; GAP-MOD10-01 and
 * GAP-MOD10-13's writer half; coordinator, 23 Dec 2026, ruling Q2 (a)): each step's own route
 * records it in `upgrade_progress` when it saves, as GD2 and GD3 already do (P-0514). Premium's
 * P1–P3 are lifestyle, career and preferences [MOD-04 plan §3]; P4 and Gold's GD4 are media. A
 * step once done stays done; there is no "skipped" state (GAP-MOD04-02 states none).
 */

export interface UpgradeStepRef {
  flow: 'premium' | 'gold';
  step: 'lifestyle' | 'career' | 'preferences' | 'media';
}

/** P1: an answers save that answers a premium section (`option_sets.premium_only`). */
export const LIFESTYLE_STEP: readonly UpgradeStepRef[] = [{ flow: 'premium', step: 'lifestyle' }];
/** P2: a profile change that sets the job title, the industry or the employer. */
export const CAREER_STEP: readonly UpgradeStepRef[] = [{ flow: 'premium', step: 'career' }];
/** P3: a partner-preferences save. */
export const PREFERENCES_STEP: readonly UpgradeStepRef[] = [
  { flow: 'premium', step: 'preferences' },
];
/**
 * P4 and GD4: one completed profile photo or clip upload. Neither plan states a minimum, so one
 * upload completes the step (coordinator, 23 Dec 2026).
 */
export const MEDIA_STEPS: readonly UpgradeStepRef[] = [
  { flow: 'premium', step: 'media' },
  { flow: 'gold', step: 'media' },
];

/** P1 is done when the save answers at least one premium section (clearing one is not). */
export const answersCompleteLifestyle = (
  input: Readonly<Record<string, readonly string[]>>,
  catalogue: Catalogue,
): boolean =>
  Object.entries(input).some(
    ([setKey, keys]) => keys.length > 0 && catalogue.get(setKey)?.premiumOnly === true,
  );

/** P2 is done when the change sets one of its three fields to a value. */
export const changeCompletesCareer = (change: {
  job_title?: string | null;
  industry_id?: number | null;
  employer?: string | null;
}): boolean =>
  [change.job_title, change.employer].some(
    (value) => typeof value === 'string' && value.trim().length > 0,
  ) || typeof change.industry_id === 'number';
