import type { EventBatchResponse, EventIn } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import type { MemberPrincipal } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { dropCounts, screenEvents, type DropReason } from '../domain/events';
import type { BatchLimit, EventStore, SeenEvents } from '../domain/ports';

// `POST /v1/events` (MOD-18-API-02; plan §4.3 rules 1 to 9). The batch is checked against the
// owner's maximum, then consent is read inside the member's transaction (no cache: a withdrawal
// counts from the next request, rule 2), the events are screened against the catalogue, ids
// already received are dropped, and the rest are written with the server's context.

export interface EventIngestDeps {
  store: EventStore;
  seen: SeenEvents;
  limit: BatchLimit;
  /** Runs `fn` in the member's transaction (`withMemberTx`). */
  inMemberTx: <T>(memberId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;
  logger: Logger;
  now?: () => Date;
}

export interface EventIngest {
  ingest(member: MemberPrincipal, events: readonly EventIn[]): Promise<EventBatchResponse>;
}

const tooMany = (max: number) =>
  new ProblemError('validation', {
    errors: [
      {
        path: 'events',
        code: 'out_of_range',
        message: `A batch holds at most ${max} events.`,
      },
    ],
  });

export const createEventIngest = (deps: EventIngestDeps): EventIngest => {
  const now = deps.now ?? (() => new Date());
  const report = (accepted: number, dropped: readonly DropReason[]): EventBatchResponse => {
    deps.logger.info('analytics.events', { accepted, dropped: dropCounts(dropped) });
    return { accepted, dropped: dropped.length };
  };

  return {
    async ingest(member, events) {
      // GAP-MOD18-18: no guessed or unbounded limit; 503 until the owner sets one.
      const max = await deps.limit.max();
      if (max === null) throw new ProblemError('dependency_unavailable');
      if (events.length > max) throw tooMany(max);

      let claimed: string[] = [];
      try {
        return await deps.inMemberTx(member.memberId, async (tx) => {
          if (!(await deps.store.hasConsent(tx, member.memberId))) {
            return report(
              0,
              events.map((): DropReason => 'no_consent'),
            );
          }
          const { kept, dropped } = screenEvents(events, now());
          const fresh =
            kept.length === 0
              ? new Set<string>()
              : await deps.seen.claim(
                  member.memberId,
                  kept.map((event) => event.id),
                );
          claimed = [...fresh];
          const toWrite = kept.filter((event) => fresh.has(event.id));
          const all: DropReason[] = [
            ...dropped,
            ...kept.filter((event) => !fresh.has(event.id)).map((): DropReason => 'duplicate'),
          ];
          if (toWrite.length === 0) return report(0, all);
          const context = await deps.store.contextOf(tx, member.memberId, member.sessionId);
          const accepted = await deps.store.insert(tx, member.memberId, context, toWrite);
          return report(accepted, all);
        });
      } catch (error) {
        // Nothing was written: forget the ids, so the client's retry is stored (rule 8).
        if (claimed.length > 0) await deps.seen.release(member.memberId, claimed).catch(() => {});
        throw error;
      }
    },
  };
};
