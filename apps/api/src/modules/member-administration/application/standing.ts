import { ProblemError } from '../../../platform/errors';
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
    appeal: AppealRow | null;
    can_appeal: boolean;
    appeal_until: string;
  }[];
}

export interface StandingServiceDeps {
  store: StandingStore;
  now?: () => Date;
}

export const appealWindowDays = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.window_days'), DEFAULT_APPEAL_WINDOW_DAYS);
export const appealSlaHours = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.sla_hours'), DEFAULT_APPEAL_SLA_HOURS);

export const createStandingService = ({ store, now = () => new Date() }: StandingServiceDeps) => ({
  read: (memberId: string): Promise<AccountStanding> =>
    store.inTransaction(memberId, async (tx) => {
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
    }),
});

export type StandingService = ReturnType<typeof createStandingService>;
