import { ProblemError } from '../../../platform/errors';
import { errorLabel, type Logger } from '../../../platform/logger';
import {
  actionsFor,
  appealUntil,
  appealWindowOpen,
  DEFAULT_APPEAL_SLA_HOURS,
  DEFAULT_APPEAL_WINDOW_DAYS,
  mostSevere,
  positiveInt,
  type AccountStatus,
  type StandingAction,
} from '../domain/standing';
import type {
  AgeCheckRow,
  AppealRow,
  LegalPendingItem,
  LegalPendingPort,
  RestrictionRow,
  StandingStore,
  StandingTx,
} from './standing-ports';

// `GET /v1/me/account-status` (MOD-05-API-07; MOD-05 plan §4.1): H6 and AS1.

export interface AccountStanding {
  status: AccountStatus;
  restriction: {
    id: string;
    kind: RestrictionRow['kind'];
    scope: RestrictionRow['scope'];
    ends_at: string | null;
    message_key: string | null;
    reason_category: string | null;
  } | null;
  appeal: AppealRow | null;
  can_appeal: boolean;
  appeal_until: string | null;
  appeal_reply_hours: number;
  credited_days: number;
  actions: StandingAction[];
  // MOD-09-API-05 (P-0502, TRX-291): added.
  age_check: AgeCheckRow | null;
  warnings: {
    id: string;
    created_at: string;
    message_key: string | null;
    member_warning_key: string | null;
    appeal: AppealRow | null;
    can_appeal: boolean;
    appeal_until: string;
  }[];
  /** Null when the re-accept block could not be read just now (coordinator, 16 Dec 2026). */
  legal: { pending: LegalPendingItem[] } | null;
}

export interface StandingServiceDeps {
  store: StandingStore;
  /** The re-accept block (MOD-16-API-01b; GAP-MOD16-22), read after the standing. */
  legal: LegalPendingPort;
  logger: Logger;
  now?: () => Date;
}

export const appealWindowDays = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.window_days'), DEFAULT_APPEAL_WINDOW_DAYS);
export const appealSlaHours = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.sla_hours'), DEFAULT_APPEAL_SLA_HOURS);

export const createStandingService = ({
  store,
  legal,
  logger,
  now = () => new Date(),
}: StandingServiceDeps) => {
  /**
   * The only screen a suspended or banned member can open must not fail because the legal read
   * did: `legal` is null, "could not be read", never an empty list that would say nothing is due
   * (coordinator, 16 Dec 2026). Acceptance is still enforced where it gates an action.
   */
  const legalBlock = async (memberId: string) => {
    try {
      return await legal.pendingFor(memberId);
    } catch (error) {
      logger.error('account status legal block unavailable, answering legal: null', {
        error: errorLabel(error),
      });
      return null;
    }
  };
  return {
    read: async (memberId: string): Promise<AccountStanding> => ({
      ...(await store.inTransaction(memberId, async (tx) => {
        const status = await tx.status();
        // The guard has read the status already: a missing account here is a race with deletion.
        if (!status) throw new ProblemError('session_expired');
        const at = now();
        const windowDays = await appealWindowDays(tx);
        const live = mostSevere(await tx.liveRestrictions());
        const appeal = live ? await tx.appealOf(live.id) : null;
        const canAppeal = !!live && !appeal && appealWindowOpen(live.created_at, windowDays, at);
        // AS1 "Cleared": paid days credited back at the last lift, while that lift is recent.
        const lifted = await tx.lastLifted();
        const credited =
          lifted?.lifted_at && appealWindowOpen(lifted.lifted_at, windowDays, at)
            ? lifted.paid_days_credited
            : 0;
        return {
          status,
          restriction: live && {
            id: live.id,
            kind: live.kind,
            scope: live.scope,
            ends_at: live.ends_at,
            message_key: live.member_message_key,
            reason_category: live.reason_category,
          },
          appeal,
          can_appeal: canAppeal,
          appeal_until: live ? appealUntil(live.created_at, windowDays).toISOString() : null,
          appeal_reply_hours: await appealSlaHours(tx),
          credited_days: credited,
          actions: actionsFor(status, canAppeal),
          // MOD-09-API-05 (P-0502): the age check and the warnings still inside the window.
          age_check: await tx.ageCheck(),
          warnings: await Promise.all(
            (await tx.warnings(new Date(at.getTime() - windowDays * 86_400_000))).map(
              async (warning) => {
                const appealed = await tx.appealOfAction(warning.id);
                return {
                  ...warning,
                  appeal: appealed,
                  can_appeal: !appealed && appealWindowOpen(warning.created_at, windowDays, at),
                  appeal_until: appealUntil(warning.created_at, windowDays).toISOString(),
                };
              },
            ),
          ),
        };
      })),
      // Its own read, after the standing: a member with no account left has failed above already.
      legal: await legalBlock(memberId),
    }),
  };
};

export type StandingService = ReturnType<typeof createStandingService>;
