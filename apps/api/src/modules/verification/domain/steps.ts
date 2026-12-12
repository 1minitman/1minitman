import { BADGE_STEPS } from '@1minitman/contracts';

// The Black Badge stepper (MOD-06-API-02, P-0410, TRX-221; plan §4.3 rule 4). Pure.
//
// Five steps are recorded when the member does them (`phone`, `consent`, `face_check`, `vibe`,
// `pay`); three are read from the member's state whenever they are needed (`photo`, `about`,
// `media`, coordinator 12 Dec 2026), so a member who already has them never redoes them and the
// stored array never disagrees with the profile. `GET /v1/badge`, every step answer and the submit
// (MOD-06-API-05) use this one rule.

export type BadgeStep = (typeof BADGE_STEPS)[number];

/** The steps stored in `badge_applications.steps_done` when done. */
export const RECORDED_STEPS: ReadonlySet<BadgeStep> = new Set([
  'phone',
  'consent',
  'face_check',
  'vibe',
  'pay',
]);

/** The member's state that settles the derived steps. */
export interface DerivedState {
  /** The main slot's asset is `active`: processed, moderation approved, face match passed. */
  mainPhotoAccepted: boolean;
  /** `profiles.bio` is set. */
  hasBio: boolean;
}

/** TRX-221: photo is the accepted main photo; about the bio; media the main photo (no minimum). */
export const derivedSteps = (state: DerivedState): BadgeStep[] => [
  ...(state.mainPhotoAccepted ? (['photo', 'media'] as const) : []),
  ...(state.hasBio ? (['about'] as const) : []),
];

/**
 * The steps done, in stepper order, and the first not done (`pay` once all are done, as the
 * column has no "none"): the stored recorded steps with the derived ones.
 */
export const effectiveSteps = (
  stored: readonly string[],
  state: DerivedState,
): { steps_done: BadgeStep[]; current_step: BadgeStep } => {
  const done = new Set<string>([
    ...stored.filter((step) => RECORDED_STEPS.has(step as BadgeStep)),
    ...derivedSteps(state),
  ]);
  const steps_done = BADGE_STEPS.filter((step) => done.has(step));
  const current_step = BADGE_STEPS.find((step) => !done.has(step)) ?? 'pay';
  return { steps_done, current_step };
};

/** The stored array after recording `step` (only recorded steps are ever stored). */
export const withStep = (stored: readonly string[], step: BadgeStep): BadgeStep[] => {
  if (!RECORDED_STEPS.has(step))
    return BADGE_STEPS.filter((s) => stored.includes(s) && RECORDED_STEPS.has(s));
  const set = new Set([...stored, step]);
  return BADGE_STEPS.filter((s) => set.has(s) && RECORDED_STEPS.has(s));
};
