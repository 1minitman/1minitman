import { ProblemError } from '../../../platform/errors';
import { parseSanctionDurations } from '../domain/sanctions';
import type { AccountSignal } from './account-signal';
import type { BillingPort, MemberScope, SessionDenyList } from './member-actions-ports';
import type { SanctionActor, SanctionOutcome } from './sanction-ports';
import { errorLabel } from '../../../platform/logger';

// A11 restrict, suspend and lift as a service (MOD-05-API-05, P-0401, TRX-214). The store's
// transaction first; then what must follow a commit and never undo it: the revoked sessions on the
// denylist, the web subscription paused or resumed (GAP-MOD05-10), and the member's sockets told.
// A failed step is logged, not returned.

/** The store's surface the service needs (infrastructure/sanction-store.ts). */
export interface SanctionWrites {
  create(
    kind: 'restricted' | 'suspended',
    actor: SanctionActor,
    memberId: string,
    input: {
      reasonCode: string;
      reason: string;
      scope?: string[];
      durationHours?: number;
      endsAt?: string;
      days?: number;
    },
    durations: ReturnType<typeof parseSanctionDurations>,
  ): Promise<SanctionOutcome>;
  lift(
    kind: 'restricted' | 'suspended',
    actor: SanctionActor,
    memberId: string,
    restrictionId: string,
    input: { reason: string; creditDays: number },
  ): Promise<SanctionOutcome>;
  startOf(memberId: string, restrictionId: string): Promise<Date | null>;
}

export interface SanctionsDeps {
  store: SanctionWrites;
  /** Rule 2: the member against the admin's scopes for the route's permission (404 outside). */
  scope: MemberScope;
  /** `safety.sanction_durations`, read per request. */
  durations: () => Promise<unknown>;
  /** After commit: the revoked sessions on `sess:deny:{id}`. */
  denyList: SessionDenyList;
  billing: BillingPort;
  signal: AccountSignal;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export const createSanctions = (deps: SanctionsDeps) => {
  const after = async (steps: (() => Promise<void>)[]) => {
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        deps.warn?.('sanction follow-up failed after commit', {
          error: errorLabel(error),
        });
      }
    }
  };

  const inScope = async (actor: SanctionActor, memberId: string) => {
    if (!(await deps.scope.inScope(actor.adminId, actor.permission, memberId))) {
      throw new ProblemError('not_found');
    }
  };

  const settled = async (outcome: SanctionOutcome, extra: (() => Promise<void>)[] = []) => {
    const memberId = outcome.sanction.member_id;
    await after([
      () =>
        outcome.revokedSessions.length > 0
          ? deps.denyList.deny(outcome.revokedSessions)
          : Promise.resolve(),
      ...extra,
      () => deps.signal.changed(memberId, outcome.sanction.account_status),
    ]);
    return outcome.sanction;
  };

  return {
    async restrict(
      actor: SanctionActor,
      memberId: string,
      input: {
        scope?: string[];
        reason_code: string;
        duration_hours?: number;
        ends_at?: string;
        reason: string;
      },
    ) {
      await inScope(actor, memberId);
      const durations = parseSanctionDurations(await deps.durations());
      const outcome = await deps.store.create(
        'restricted',
        actor,
        memberId,
        {
          reasonCode: input.reason_code,
          reason: input.reason,
          ...(input.scope ? { scope: input.scope } : {}),
          ...(input.duration_hours !== undefined ? { durationHours: input.duration_hours } : {}),
          ...(input.ends_at !== undefined ? { endsAt: input.ends_at } : {}),
        },
        durations,
      );
      return settled(outcome);
    },

    async suspend(
      actor: SanctionActor,
      memberId: string,
      input: { reason_code: string; days?: number; reason: string },
    ) {
      await inScope(actor, memberId);
      const durations = parseSanctionDurations(await deps.durations());
      const outcome = await deps.store.create(
        'suspended',
        actor,
        memberId,
        {
          reasonCode: input.reason_code,
          reason: input.reason,
          ...(input.days !== undefined ? { days: input.days } : {}),
        },
        durations,
      );
      return settled(outcome, [() => deps.billing.pauseWebSubscription(memberId)]);
    },

    async liftRestriction(
      actor: SanctionActor,
      memberId: string,
      restrictionId: string,
      input: { credit_days?: number; reason: string },
    ) {
      await inScope(actor, memberId);
      const outcome = await deps.store.lift('restricted', actor, memberId, restrictionId, {
        reason: input.reason,
        creditDays: input.credit_days ?? 0,
      });
      return settled(outcome);
    },

    async liftSuspension(
      actor: SanctionActor,
      memberId: string,
      restrictionId: string,
      input: { credit_days?: number; reason: string },
    ) {
      await inScope(actor, memberId);
      // Rule 12: the paid days lost while suspended are credited unless the admin names a figure.
      let creditDays = input.credit_days;
      if (creditDays === undefined) {
        const since = await deps.store.startOf(memberId, restrictionId);
        if (!since) throw new ProblemError('not_found');
        creditDays = Math.min(366, Math.max(0, await deps.billing.lostPaidDays(memberId, since)));
      }
      const outcome = await deps.store.lift('suspended', actor, memberId, restrictionId, {
        reason: input.reason,
        creditDays,
      });
      return settled(outcome, [() => deps.billing.resumeWebSubscription(memberId)]);
    },
  };
};

export type Sanctions = ReturnType<typeof createSanctions>;
