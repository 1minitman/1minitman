import { MEDIA_BULK_DECIDE_CEILING } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type {
  MediaBulkDecideInput,
  MediaDecideInput,
  MemberNotifier,
  ModerationActor,
  ModerationEvents,
  ModerationStore,
  PromptDecideInput,
  QueueQuery,
  WriteEffects,
} from './ports';
import { errorLabel } from '../../../platform/logger';

// A13 as a service (MOD-04-API-05, TRX-206): config read per request, the store's transaction,
// then the effects that must follow a commit and never undo it: stream events and the member's
// notice. Profile strength is recomputed inside the store's transaction. A failed effect is logged, not returned.

export interface ModerationDeps {
  store: ModerationStore;
  /** `cases.claim_timeout_minutes` and `media.bulk_decide_max`, read per request. */
  config: {
    claimTimeoutMinutes(): Promise<number>;
    bulkDecideMax(): Promise<number>;
  };
  /** True in production: prompt removal is refused there until GAP-MOD04-12 is settled. */
  production: boolean;
  events?: ModerationEvents;
  notify?: MemberNotifier;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export type Moderation = ReturnType<typeof createModeration>;

export const createModeration = (deps: ModerationDeps) => {
  const settle = async (tasks: (Promise<void> | undefined)[], what: string) => {
    for (const result of await Promise.allSettled(tasks.filter(Boolean))) {
      if (result.status === 'rejected') {
        deps.warn?.(`${what} failed after commit`, {
          error: errorLabel(result.reason),
        });
      }
    }
  };

  const afterDecision = (effects: WriteEffects) =>
    settle(
      [
        ...effects.queues.map((queue) =>
          deps.events?.queueCounts({ queue, country: effects.country }),
        ),
        effects.notify
          ? deps.notify?.({
              kind: effects.notify.kind,
              memberId: effects.memberId,
              reasonCode: effects.notify.reasonCode,
              memberMessageKey: effects.notify.memberMessageKey,
            })
          : undefined,
      ],
      'moderation effect',
    );

  const afterClaim = (
    effects: WriteEffects,
    mediaId: string,
    caseIds: string[],
    claimedBy: string | null,
  ) =>
    settle(
      effects.queues.map((queue) =>
        deps.events?.caseClaimed({ queue, caseIds, mediaId, claimedBy, country: effects.country }),
      ),
      'case.claimed',
    );

  return {
    queue: (actor: ModerationActor, query: QueueQuery) => deps.store.queue(actor, query),
    detail: (actor: ModerationActor, mediaId: string) => deps.store.detail(actor, mediaId),
    rejectReasons: async () => ({ items: await deps.store.rejectReasons() }),

    async claim(actor: ModerationActor, mediaId: string) {
      const outcome = await deps.store.claim(
        actor,
        mediaId,
        await deps.config.claimTimeoutMinutes(),
      );
      await afterClaim(
        outcome.effects,
        mediaId,
        outcome.cases.map((c) => c.case_id),
        actor.adminId,
      );
      return { media_id: outcome.media_id, cases: outcome.cases };
    },

    async release(actor: ModerationActor, mediaId: string) {
      const outcome = await deps.store.release(actor, mediaId);
      await afterClaim(
        outcome.effects,
        mediaId,
        outcome.cases.map((c) => c.case_id),
        null,
      );
      return { media_id: outcome.media_id, cases: outcome.cases };
    },

    async decide(actor: ModerationActor, mediaId: string, input: MediaDecideInput) {
      const { effects, ...answer } = await deps.store.decide(
        actor,
        mediaId,
        input,
        await deps.config.claimTimeoutMinutes(),
      );
      await afterDecision(effects);
      return answer;
    },

    async bulkDecide(actor: ModerationActor, input: MediaBulkDecideInput) {
      // Rule 20: at most `media.bulk_decide_max`, never above the schema's 50.
      const max = Math.min(await deps.config.bulkDecideMax(), MEDIA_BULK_DECIDE_CEILING);
      if (new Set(input.media_ids).size > max) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'media_ids', code: 'too_long', message: `At most ${max} items at once` },
          ],
        });
      }
      const { effects, ...answer } = await deps.store.bulkDecide(
        actor,
        input,
        await deps.config.claimTimeoutMinutes(),
      );
      for (const one of effects) await afterDecision(one);
      return answer;
    },

    async decidePrompt(actor: ModerationActor, answerId: string, input: PromptDecideInput) {
      const { effects, ...answer } = await deps.store.decidePrompt(
        actor,
        answerId,
        input,
        deps.production,
      );
      await afterDecision(effects);
      return answer;
    },
  };
};
