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
  legal: { pending: LegalPendingItem[] };
}

export interface StandingServiceDeps {
  store: StandingStore;
  /** The re-accept block (MOD-16-API-01b; GAP-MOD16-22), read after the standing. */
  legal: LegalPendingPort;
  now?: () => Date;
}

export const appealWindowDays = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.window_days'), DEFAULT_APPEAL_WINDOW_DAYS);
export const appealSlaHours = async (tx: StandingTx) =>
  positiveInt(await tx.config('appeals.sla_hours'), DEFAULT_APPEAL_SLA_HOURS);

export const createStandingService = ({
  store,
  legal,
  now = () => new Date(),
}: StandingServiceDeps) => ({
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
      };
    })),
    // Its own read, after the standing: a member with no account left has failed above already.
    legal: await legal.pendingFor(memberId),
  }),
});

export type StandingService = ReturnType<typeof createStandingService>;
