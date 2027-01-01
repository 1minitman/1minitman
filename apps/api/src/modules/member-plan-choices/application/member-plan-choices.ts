import {
  INTERNATIONAL_COUNTRIES_MAX,
  SAFETY_BRIEFING_CARDS,
  UPGRADE_FLOW_STEPS,
  UPGRADE_GATE_KINDS,
  type UpgradePlan,
  type UpgradeStep,
} from '@1minitman/contracts';
import { roleAtLeast } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type {
  BriefingAckRow,
  LapseChoiceRow,
  LapseLimits,
  MemberPlanChoicesStore,
  MemberPlanChoicesTx,
  MemberRole,
  PendingActionKind,
  PendingActionRow,
} from './ports';
import type { ClientKind } from '../../../platform/auth/principals';

/** The contract's `PendingActionSummary` (no row id). */
const summaryOf = (row: PendingActionRow | null) =>
  row
    ? {
        kind: row.kind,
        gate: row.gate,
        target_user_id: row.target_user_id,
        target_ref: row.target_ref,
        created_at: row.created_at,
        expires_at: row.expires_at,
      }
    : null;

// MOD-10-API-07 (P-0514, TRX-301; MOD-10 plan §4.1, §4.3 rules 10, 11 and 21). Nothing here grants
// or revokes: the lapse itself is billing.grace's (MOD-10-WRK-01), through the entitlement service.

/** The `lapse_choices` CHECK: `hide_until` at most 90 days after the row is written (GAP-MOD10-43). */
export const LAPSE_HIDE_CEILING_DAYS = 90;
const DAY_MS = 86_400_000;

export interface LapseChoicesInput {
  kept_media_ids: string[];
  kept_conversation_ids: string[];
}

type FieldCode = 'required' | 'out_of_range' | 'not_allowed';
const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/** Whether `count` fits `limit` (`null`: no limit). */
export const fits = (count: number, limit: number | null): boolean =>
  limit === null || count <= limit;

/**
 * What a saved choice stores as `hide_until`: the end the lapse will set (`lapse_hide_end`, the
 * period end plus `lapse.hide_extras_days` held to GREATEST(LEAST(key, 90), 1) days), but never
 * later than the CHECK allows (90 days from the save). P-1380, review of #1313: one formula with
 * the lapse, so a key of 0 or below still leaves the choice ahead of the lapse, where the lapse
 * reads it, and the lapse re-stamps it (P-1378).
 */
export const hideUntilOf = (hideEnd: Date, now: Date): Date =>
  new Date(Math.min(hideEnd.getTime(), now.getTime() + LAPSE_HIDE_CEILING_DAYS * DAY_MS));

/** The kept media and conversations against the new role's limits (rule 10, BL6). */
export const checkLapseChoices = (
  kept: { photos: number; clips: number; conversations: number; mainKept: boolean },
  limits: LapseLimits,
): void => {
  if (!kept.mainKept) {
    throw invalid('kept_media_ids', 'required', 'The main photo is always kept');
  }
  if (!fits(kept.photos, limits.photos)) {
    throw invalid('kept_media_ids', 'out_of_range', `At most ${limits.photos} photos`);
  }
  if (!fits(kept.clips, limits.clips)) {
    throw invalid('kept_media_ids', 'out_of_range', `At most ${limits.clips} clips`);
  }
  if (!fits(kept.conversations, limits.conversations)) {
    throw invalid(
      'kept_conversation_ids',
      'out_of_range',
      `At most ${limits.conversations} open conversations`,
    );
  }
};

/**
 * GD2 and GD3 (rule 21, GAP-MOD10-01 as applied): a Gold member, or a verified member (Black
 * Badge) in the Gold flow. Storing early grants nothing: discovery reads the countries only under
 * an active Gold role (`discovery.international`).
 */
const requireGoldFlow = async (tx: MemberPlanChoicesTx): Promise<void> => {
  const { role, verified } = await tx.standing();
  if (role !== 'SUPER' && !verified) {
    throw new ProblemError('entitlement', { entitlement: 'discovery.international' });
  }
};

export const createMemberPlanChoices = (deps: {
  store: MemberPlanChoicesStore;
  now?: () => Date;
  /**
   * P-1155: after saved international countries, the member's cached deck lists are dropped
   * (discovery's `redisDeckInvalidation`). Never throws; absent, nothing to drop.
   */
  deckChanged?: (memberId: string) => Promise<void>;
}) => {
  const now = deps.now ?? (() => new Date());

  /** `PUT /v1/me/lapse-choices` (BL6). */
  /**
   * `GET /v1/me/lapse-choices` (BL6 read-back; P-0900, TRX-675): the role after the lapse and its
   * limits (`role_after_lapse`, so a Black Badge member's are right), the saved choice or null, and
   * `hide_until`: when the lapse will end the hide, the period end plus `lapse.hide_extras_days`
   * held to GREATEST(LEAST(key, 90), 1) days, by the formula the lapse itself uses (P-1380, TRX-1155: `lapse_hide_end`, so the
   * date shown is the date the lapse sets, with a choice saved or not); null while the key is
   * unset. No lapse coming: 409, as the PUT answers.
   */
  const readLapseChoices = (memberId: string) =>
    deps.store.inTransaction(memberId, async (tx) => {
      const lapsing = await tx.lapsingSubscription();
      if (!lapsing) {
        throw new ProblemError('illegal_state', {
          detail: 'No plan is about to lapse: nothing to choose yet.',
        });
      }
      const toRole = await tx.roleAfterLapse(lapsing.id, lapsing.lapseAt);
      const [limits, choice, hideUntil] = await Promise.all([
        tx.limitsOf(toRole),
        tx.savedLapseChoice(lapsing.id),
        tx.hideEnd(lapsing.lapseAt),
      ]);
      return {
        subscription_id: lapsing.id,
        lapse_at: lapsing.lapseAt.toISOString(),
        to_role: toRole,
        limits,
        choice,
        hide_until: hideUntil,
      };
    });

  const saveLapseChoices = (memberId: string, input: LapseChoicesInput): Promise<LapseChoiceRow> =>
    deps.store.inTransaction(memberId, async (tx) => {
      await tx.lockMedia();
      const lapsing = await tx.lapsingSubscription();
      if (!lapsing) {
        throw new ProblemError('illegal_state', {
          detail: 'No plan is about to lapse: nothing to choose yet.',
        });
      }
      const hideEnd = await tx.hideEnd(lapsing.lapseAt);
      if (hideEnd === null) {
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: 'lapse.hide_extras_days is not set',
          },
          { expected: true },
        );
      }
      const media = await tx.ownMedia(input.kept_media_ids);
      if (media.length !== input.kept_media_ids.length) throw new ProblemError('not_found');
      const conversations = await tx.ownOpenConversations(input.kept_conversation_ids);
      if (conversations.length !== input.kept_conversation_ids.length) {
        throw new ProblemError('not_found');
      }
      const toRole = await tx.roleAfterLapse(lapsing.id, lapsing.lapseAt);
      const main = await tx.mainPhoto();
      checkLapseChoices(
        {
          photos: media.filter((row) => row.kind === 'photo').length,
          clips: media.filter((row) => row.kind === 'clip').length,
          conversations: conversations.length,
          mainKept: main === null || input.kept_media_ids.includes(main),
        },
        await tx.limitsOf(toRole),
      );
      return tx.replaceLapseChoice({
        subscriptionId: lapsing.id,
        fromPlan: lapsing.plan,
        toRole,
        keptMediaIds: input.kept_media_ids,
        keptConversationIds: input.kept_conversation_ids,
        hideUntil: hideUntilOf(new Date(hideEnd), now()),
      });
    });

  /** `PUT /v1/me/international` (GD2). */
  const saveInternational = async (
    memberId: string,
    countries: string[],
  ): Promise<{ countries: string[] }> => {
    const result = await deps.store.inTransaction(memberId, async (tx) => {
      await requireGoldFlow(tx);
      const cap = await tx.goldCountryCap();
      if (cap === null) {
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: 'discovery.international_countries is not set for Gold',
          },
          { expected: true },
        );
      }
      if (countries.length > Math.min(cap, INTERNATIONAL_COUNTRIES_MAX)) {
        throw invalid(
          'countries',
          'out_of_range',
          `At most ${Math.min(cap, INTERNATIONAL_COUNTRIES_MAX)}`,
        );
      }
      // P-0938 (TRX-713, GAP-MOD10-116): the member's own country is not international.
      const home = await tx.homeCountry();
      const own = home === null ? -1 : countries.indexOf(home);
      if (own >= 0) {
        throw invalid(`countries.${own}`, 'not_allowed', `${home} is your own country`);
      }
      const open = new Set(await tx.internationalCountries(countries));
      const closed = countries.find((code) => !open.has(code));
      if (closed) {
        throw invalid('countries', 'not_allowed', `${closed} does not take international members`);
      }
      const saved = await tx.replaceCountries(countries);
      await tx.completeGoldStep('international');
      return { countries: saved };
    });
    await deps.deckChanged?.(memberId);
    return result;
  };

  /**
   * `GET /v1/me/international` (GD2 read-back; P-0922, TRX-697): the saved countries in order, an
   * empty list when none; the PUT's access. Writes nothing and records no step.
   */
  const readInternational = (memberId: string): Promise<{ countries: string[] }> =>
    deps.store.inTransaction(memberId, async (tx) => {
      await requireGoldFlow(tx);
      return { countries: await tx.savedCountries() };
    });

  /** `POST /v1/me/safety-briefing/ack` (GD3). */
  const acknowledgeBriefing = (
    memberId: string,
    input: { cards_viewed: number[]; briefing_version: number },
  ): Promise<BriefingAckRow> =>
    deps.store.inTransaction(memberId, async (tx) => {
      if (!SAFETY_BRIEFING_CARDS.every((card) => input.cards_viewed.includes(card))) {
        throw invalid('cards_viewed', 'required', 'All four cards are viewed first');
      }
      await requireGoldFlow(tx);
      const months = await tx.briefingRefreshMonths();
      if (months === null) {
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: 'gold.briefing_refresh_months is not set',
          },
          { expected: true },
        );
      }
      const ack =
        (await tx.liveBriefingAck(input.briefing_version)) ??
        (await tx.insertBriefingAck({
          version: input.briefing_version,
          cards: input.cards_viewed,
          months,
        }));
      await tx.completeGoldStep('safety_briefing');
      return ack;
    });

  /** The role that holds each plan (`CLASSIC` Premium, `SUPER` Gold). */
  const HOLDS: Record<UpgradePlan, MemberRole> = { premium: 'CLASSIC', gold: 'SUPER' };

  /** TRX-068: the upgrade routes are for a verified member (Black Badge). */
  const requireVerified = async (tx: MemberPlanChoicesTx) => {
    const standing = await tx.standing();
    if (!standing.verified) {
      throw new ProblemError('entitlement', {
        detail: 'The upgrade flow is open to verified members',
        entitlement: 'profile.premium_sections',
        upsell: 'B0',
      });
    }
    return standing;
  };

  /**
   * `GET /v1/upgrade?plan=` (D15; P-0877, TRX-652, GAP-MOD10-01): the flow's steps, the first not
   * done and, once the plan is held, the gate's open action delivered once (no server replay).
   * Only the app performs the action, so only an app read completes it; a web read shows it and
   * leaves it open (P-0919, TRX-694, GAP-MOD10-110).
   */
  const upgrade = (memberId: string, plan: UpgradePlan, clientKind: ClientKind) =>
    deps.store.inTransaction(memberId, async (tx) => {
      const { role } = await requireVerified(tx);
      const held = roleAtLeast(role, HOLDS[plan]);
      // P-0926 (TRX-701): the plan's photo and clip slots, for P4/GD4.
      const limits = await tx.limitsOf(HOLDS[plan]);
      const mediaLimits = { photos: limits.photos, clips: limits.clips };
      const action = await tx.openPendingAction(plan);
      if (held) {
        if (action && clientKind === 'app') await tx.completePendingAction(action.id);
        return {
          plan,
          held,
          steps: [],
          next: null,
          pending_action: summaryOf(action),
          media_limits: mediaLimits,
        };
      }
      const done = new Set(await tx.upgradeSteps(plan));
      const steps = UPGRADE_FLOW_STEPS[plan].map((step: UpgradeStep) => ({
        step,
        done: step !== 'pay' && done.has(step),
      }));
      return {
        plan,
        held,
        steps,
        next: steps.find((s) => !s.done)?.step ?? null,
        pending_action: summaryOf(action),
        media_limits: mediaLimits,
      };
    });

  /** `POST /v1/pending-actions` (P6, GD6; P-0877): the action that opened a paid gate. */
  const recordPendingAction = (
    memberId: string,
    input: {
      kind: PendingActionKind;
      gate: UpgradePlan;
      target_user_id?: string | undefined;
      target_ref?: string | undefined;
    },
  ) =>
    deps.store.inTransaction(memberId, async (tx) => {
      await requireVerified(tx);
      if (!(UPGRADE_GATE_KINDS[input.gate] as readonly string[]).includes(input.kind)) {
        throw invalid(
          'kind',
          'not_allowed',
          `${input.kind} is not an action of the ${input.gate} gate`,
        );
      }
      const needsTarget = input.kind !== 'go_international';
      if (needsTarget && !input.target_user_id) {
        throw invalid('target_user_id', 'required', `Required for ${input.kind}`);
      }
      if (!needsTarget && input.target_user_id) {
        throw invalid('target_user_id', 'not_allowed', `${input.kind} names no member`);
      }
      if (input.target_user_id && !(await tx.targetAvailable(input.target_user_id))) {
        throw new ProblemError('not_found');
      }
      return summaryOf(
        await tx.replacePendingAction({
          kind: input.kind,
          gate: input.gate,
          targetUserId: input.target_user_id ?? null,
          targetRef: input.target_ref ?? null,
        }),
      )!;
    });

  return {
    readLapseChoices,
    saveLapseChoices,
    saveInternational,
    readInternational,
    acknowledgeBriefing,
    upgrade,
    recordPendingAction,
  };
};

export type MemberPlanChoices = ReturnType<typeof createMemberPlanChoices>;
