import type { EntitlementResolver } from '@1minitman/entitlements';
import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { AbuseRuleEvaluator } from '../../member-identity';
import { TEXT_FIELD_SURFACES, type ProfileChange } from '../domain/profile';
import { CAREER_STEP, changeCompletesCareer } from '../domain/upgrade-steps';
import { parseStrengthWeights, profileStrength, type Strength } from '@1minitman/db';
import type { MediaSlotRow, ProfileRow, ProfileStore, ProfileTx, StrengthPlan } from './ports';

// The member's own profile (MOD-04-API-01; MOD-04 plan §4.1, §4.3 rules 1–5; TRX-068, TRX-069).

const DAY_MS = 86_400_000;

export interface ProfileServiceDeps {
  store: ProfileStore;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
  now?: () => Date;
}

export interface ProfileView extends Omit<ProfileRow, 'languages'> {
  languages: string[];
  nickname_next_change_at: string | null;
  strength_hint: Strength['hint'];
}

export interface OwnProfile {
  profile: ProfileView | null;
  media: MediaSlotRow[];
  prompts: { count: number; positions: number[] };
  upgrade_progress: { premium: string[]; gold: string[] };
}

const fieldProblem = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/** The plan facts strength reads, from the member's resolved entitlements. */
export const strengthPlanOf = async (
  entitlements: EntitlementResolver,
  memberId: string,
): Promise<StrengthPlan> => {
  const resolved = await entitlements.resolve(memberId);
  const values: Record<string, unknown> = resolved?.entitlements ?? {};
  const photosMax = values['media.photos_max'];
  return {
    // `null` is unlimited: the photo target is then 3 (TRX-069).
    photosMax: typeof photosMax === 'number' ? photosMax : 3,
    premiumSections: values['profile.premium_sections'] === true,
  };
};

/**
 * Scores the member's profile from the stored rows and the owner's weights, and stores the
 * score. MOD-04-API-02 calls it in the same transaction as an answers write.
 */
export const recomputeStrength = async (tx: ProfileTx, plan: StrengthPlan): Promise<Strength> => {
  const [inputs, weights] = await Promise.all([
    tx.strengthInputs(plan),
    tx.config('profile.strength_weights'),
  ]);
  const strength = profileStrength(inputs, parseStrengthWeights(weights));
  await tx.writeStrength(strength.score);
  return strength;
};

const nextChangeAt = (row: ProfileRow, cooldownDays: number, now: Date): string | null => {
  if (row.nickname_is_default || row.nickname_changed_at === null) return null;
  const next = new Date(new Date(row.nickname_changed_at).getTime() + cooldownDays * DAY_MS);
  return next > now ? next.toISOString() : null;
};

const cooldownDays = async (tx: ProfileTx): Promise<number> => {
  const value = await tx.config('nickname.change_cooldown_days');
  const days = Number(value);
  return Number.isFinite(days) && days >= 0 ? days : 21;
};

export const createProfileService = (deps: ProfileServiceDeps) => {
  const now = deps.now ?? (() => new Date());

  const view = async (tx: ProfileTx, plan: StrengthPlan): Promise<ProfileView | null> => {
    const row = await tx.profile();
    if (!row) return null;
    const [inputs, weights, days] = await Promise.all([
      tx.strengthInputs(plan),
      tx.config('profile.strength_weights'),
      cooldownDays(tx),
    ]);
    const { hint } = profileStrength(inputs, parseStrengthWeights(weights));
    return { ...row, nickname_next_change_at: nextChangeAt(row, days, now()), strength_hint: hint };
  };

  /** The blocks `GET /v1/me` adds (plan §4.1; GAP-MOD04-01). */
  const readOwn = async (memberId: string): Promise<OwnProfile> => {
    const plan = await strengthPlanOf(deps.entitlements, memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      const [profile, media, positions, upgrade_progress] = await Promise.all([
        view(tx, plan),
        tx.mediaSlots(),
        tx.promptPositions(),
        tx.upgradeProgress(),
      ]);
      return { profile, media, prompts: { count: positions.length, positions }, upgrade_progress };
    });
  };

  /** Rule 3: the free-text fields pass the contact-detail filter before anything is written. */
  const checkText = async (memberId: string, change: ProfileChange, locale: string) => {
    for (const field of Object.keys(TEXT_FIELD_SURFACES) as (keyof typeof TEXT_FIELD_SURFACES)[]) {
      const text = change[field];
      if (typeof text !== 'string' || text.trim() === '') continue;
      const verdict = await deps.abuse.evaluate({
        surface: TEXT_FIELD_SURFACES[field],
        text,
        locale,
        userId: memberId,
      });
      if (verdict.blocked) {
        const contact = verdict.matches.some((match) => match.key === 'contact_details');
        throw fieldProblem(
          field,
          contact ? 'contact_details' : 'not_allowed',
          contact ? 'No contact details here' : 'This text is not allowed',
        );
      }
    }
  };

  /** `PATCH /v1/me/profile` (rules 1, 3, 5): the new profile and its version. */
  const update = async (
    memberId: string,
    expected: number,
    change: ProfileChange,
  ): Promise<ProfileView> => {
    const locale = await deps.store.inTransaction(memberId, (tx) => tx.locale());
    await checkText(memberId, change, locale);
    const plan = await strengthPlanOf(deps.entitlements, memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      if (change.languages && change.languages.length > 0) {
        const known = await tx.knownLanguages(change.languages);
        const unknown = change.languages.findIndex((code) => !known.has(code));
        if (unknown >= 0)
          throw fieldProblem(`languages.${unknown}`, 'not_allowed', 'Not a language we offer');
      }
      if (
        typeof change.industry_id === 'number' &&
        !(await tx.industryExists(change.industry_id))
      ) {
        throw fieldProblem('industry_id', 'not_allowed', 'Not an industry we offer');
      }
      const written = await tx.update(expected, change);
      if (written.outcome === 'missing') throw new ProblemError('not_found');
      if (written.outcome === 'stale') {
        throw new ProblemError('precondition_failed', {
          detail: 'The profile changed since it was read.',
        });
      }
      // P2 (P-0877): a job title, industry or employer completes the Premium flow's career step.
      if (changeCompletesCareer(change)) await tx.completeUpgradeSteps(CAREER_STEP);
      await recomputeStrength(tx, plan);
      const profile = await view(tx, plan);
      if (!profile) throw new ProblemError('not_found');
      return profile;
    });
  };

  return { readOwn, update };
};

export type ProfileService = ReturnType<typeof createProfileService>;
