import type { CaseEffects, CaseStore, SafetyCaseEvents, SafetyCases } from './ports';
import { errorLabel } from '../../../platform/logger';

// A14 cases as a service (MOD-09-API-06, P-0487; TRX-279): config read per request, the store's
// transaction, then the stream events that must follow a commit and never undo it. A failed event
// is logged, not returned.

export interface SafetyCasesDeps {
  store: CaseStore;
  /** `cases.claim_timeout_minutes`, read per request (rule 14). */
  claimTimeoutMinutes: () => Promise<number>;
  events?: SafetyCaseEvents;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export const createSafetyCases = (deps: SafetyCasesDeps): SafetyCases => {
  const announce = async (effects: CaseEffects, kind: 'claimed' | 'updated') => {
    const events = deps.events;
    if (!events) return;
    const tasks: Promise<void>[] = [];
    const where = { queue: effects.queue, country: effects.country };
    if (kind === 'claimed') {
      tasks.push(
        events.caseClaimed({ ...where, caseIds: [effects.caseId], claimedBy: effects.claimedBy }),
      );
    } else {
      tasks.push(
        events.caseUpdated({
          ...where,
          caseIds: [effects.caseId],
          status: effects.status,
          claimedBy: effects.claimedBy,
        }),
      );
    }
    // GAP-MOD09-43: counts go out on change; the console refetches its own.
    if (effects.countsChanged) tasks.push(events.queueCounts(where));
    for (const result of await Promise.allSettled(tasks)) {
      if (result.status === 'rejected') {
        deps.warn?.('case event failed after commit', {
          error: errorLabel(result.reason),
        });
      }
    }
  };

  return {
    list: (actor, query) => deps.store.list(actor, query),
    detail: (actor, caseId) => deps.store.detail(actor, caseId),
    reasons: () => deps.store.reasons(),
    ladder: (actor, caseId) => deps.store.ladder(actor, caseId),

    async claimNext(actor, input) {
      const outcome = await deps.store.claimNext(
        actor,
        input.kind,
        await deps.claimTimeoutMinutes(),
      );
      await announce(outcome.effects, 'claimed');
      return outcome.case;
    },

    async claim(actor, caseId) {
      const outcome = await deps.store.claim(actor, caseId, await deps.claimTimeoutMinutes());
      await announce(outcome.effects, 'claimed');
      return outcome.case;
    },

    async release(actor, caseId) {
      const outcome = await deps.store.release(actor, caseId);
      await announce(outcome.effects, 'claimed');
      return outcome.case;
    },

    async assign(actor, caseId, input) {
      const outcome = await deps.store.assign(actor, caseId, input.admin_id);
      await announce(outcome.effects, 'claimed');
      await announce({ ...outcome.effects, countsChanged: false }, 'updated');
      return outcome.case;
    },

    async decide(actor, caseId, input) {
      const outcome = await deps.store.decide(actor, caseId, input);
      await announce(outcome.effects, 'updated');
      return outcome.kind === 'decided'
        ? { kind: 'decided', case: outcome.case }
        : {
            kind: 'pending_approval',
            approvalId: outcome.approvalId,
            expiresAt: outcome.expiresAt,
          };
    },
  };
};
