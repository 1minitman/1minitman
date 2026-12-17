import type { Logger } from '../../../platform/logger';
import type {
  AdminEscalation,
  AdminEscalationDetail,
  EscalationAcknowledge,
  EscalationActor,
  EscalationEvents,
  EscalationsQuery,
  EscalationsStore,
  EscalationStep,
  EscalationWritten,
} from './escalation-ports';

// A15, the safety desk (MOD-13-API-09, P-0587): the store's reads and writes, then
// `escalation.updated` once a write has committed. A failed event is logged and never undoes the
// write: the desk's 30-second refresh still shows it.

export interface Escalations {
  queue(
    actor: EscalationActor,
    query: EscalationsQuery,
  ): Promise<{ items: AdminEscalation[]; next_cursor: string | null }>;
  detail(actor: EscalationActor, id: string): Promise<AdminEscalationDetail>;
  acknowledge(
    actor: EscalationActor,
    id: string,
    input: EscalationAcknowledge,
  ): Promise<AdminEscalation>;
  step(actor: EscalationActor, id: string, input: EscalationStep): Promise<AdminEscalation>;
  assign(actor: EscalationActor, id: string, adminId: string): Promise<AdminEscalation>;
  /** A member's new escalation (POST /v1/safety/help, `raiseEscalation()`): notice and event. */
  announceRaised(id: string): Promise<void>;
}

export interface EscalationsDeps {
  store: EscalationsStore;
  events: EscalationEvents;
  logger: Logger;
}

export const createEscalations = ({ store, events, logger }: EscalationsDeps): Escalations => {
  const announce = async (written: EscalationWritten): Promise<AdminEscalation> => {
    await events.updated(written).catch((error: unknown) => {
      // The escalation's id only: no name, number or place (rule 28).
      logger.warn('escalation.updated not published', {
        escalation_id: written.row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
    return written.row;
  };
  return {
    queue: (actor, query) => store.queue(actor, query),
    detail: (actor, id) => store.detail(actor, id),
    acknowledge: async (actor, id, input) => announce(await store.acknowledge(actor, id, input)),
    step: async (actor, id, input) => announce(await store.step(actor, id, input)),
    assign: async (actor, id, adminId) => announce(await store.assign(actor, id, adminId)),
    announceRaised: async (id) => {
      try {
        const raised = await store.raised(id);
        if (raised) await events.created(raised);
      } catch (error) {
        logger.warn('escalation.created not announced', {
          escalation_id: id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    },
  };
};
