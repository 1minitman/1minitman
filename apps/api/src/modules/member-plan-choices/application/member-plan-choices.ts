import { INTERNATIONAL_COUNTRIES_MAX, SAFETY_BRIEFING_CARDS } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type {
  BriefingAckRow,
  LapseChoiceRow,
  LapseLimits,
  MemberPlanChoicesStore,
  MemberPlanChoicesTx,
} from './ports';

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
 * When the extras stop being hidden: the lapse plus `lapse.hide_extras_days`, but never later than
 * the CHECK allows (90 days from the save).
 */
export const hideUntilOf = (lapseAt: Date, hideDays: number, now: Date): Date =>
  new Date(
    Math.min(
      lapseAt.getTime() + hideDays * DAY_MS,
      now.getTime() + LAPSE_HIDE_CEILING_DAYS * DAY_MS,
    ),
  );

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
}) => {
  const now = deps.now ?? (() => new Date());

  /** `PUT /v1/me/lapse-choices` (BL6). */
  const saveLapseChoices = (memberId: string, input: LapseChoicesInput): Promise<LapseChoiceRow> =>
    deps.store.inTransaction(memberId, async (tx) => {
      await tx.lockMedia();
      const lapsing = await tx.lapsingSubscription();
      if (!lapsing) {
        throw new ProblemError('illegal_state', {
          detail: 'No plan is about to lapse: nothing to choose yet.',
        });
      }
      const hideDays = await tx.hideExtrasDays();
      if (hideDays === null) {
        throw new ProblemError('dependency_unavailable', {
          detail: 'lapse.hide_extras_days is not set',
        });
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
        hideUntil: hideUntilOf(lapsing.lapseAt, hideDays, now()),
      });
    });

  /** `PUT /v1/me/international` (GD2). */
  const saveInternational = (
    memberId: string,
    countries: string[],
  ): Promise<{ countries: string[] }> =>
    deps.store.inTransaction(memberId, async (tx) => {
      await requireGoldFlow(tx);
      const cap = await tx.goldCountryCap();
      if (cap === null) {
        throw new ProblemError('dependency_unavailable', {
          detail: 'discovery.international_countries is not set for Gold',
        });
      }
      if (countries.length > Math.min(cap, INTERNATIONAL_COUNTRIES_MAX)) {
        throw invalid(
          'countries',
          'out_of_range',
          `At most ${Math.min(cap, INTERNATIONAL_COUNTRIES_MAX)}`,
        );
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
        throw new ProblemError('dependency_unavailable', {
          detail: 'gold.briefing_refresh_months is not set',
        });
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

  return { saveLapseChoices, saveInternational, acknowledgeBriefing };
};

export type MemberPlanChoices = ReturnType<typeof createMemberPlanChoices>;
