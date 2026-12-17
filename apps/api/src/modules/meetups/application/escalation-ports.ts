import type {
  AdminEscalationAcknowledgeSchema,
  AdminEscalationDetailSchema,
  AdminEscalationSchema,
  AdminEscalationsQuerySchema,
  AdminEscalationStepSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { AuditContext, Scope } from '../../admin-access';

// A15 ports (MOD-13-API-09, P-0587).

export type AdminEscalation = z.output<typeof AdminEscalationSchema>;
export type AdminEscalationDetail = z.output<typeof AdminEscalationDetailSchema>;
export type EscalationsQuery = z.output<typeof AdminEscalationsQuerySchema>;
export type EscalationStep = z.output<typeof AdminEscalationStepSchema>;
export type EscalationAcknowledge = z.output<typeof AdminEscalationAcknowledgeSchema>;

export interface EscalationActor {
  context: AuditContext;
  adminId: string;
  /** The admin's scopes of `safety.escalations`. */
  scopes: Scope[];
}

/** What a desk write answers: the row as the queue shows it, and its country (event scope). */
export interface EscalationWritten {
  row: AdminEscalation;
  country: string | null;
}

export interface EscalationsStore {
  queue(
    actor: EscalationActor,
    query: EscalationsQuery,
  ): Promise<{ items: AdminEscalation[]; next_cursor: string | null }>;
  detail(actor: EscalationActor, id: string): Promise<AdminEscalationDetail>;
  acknowledge(
    actor: EscalationActor,
    id: string,
    input: EscalationAcknowledge,
  ): Promise<EscalationWritten>;
  step(actor: EscalationActor, id: string, input: EscalationStep): Promise<EscalationWritten>;
  assign(actor: EscalationActor, id: string, adminId: string): Promise<EscalationWritten>;
  /**
   * A new escalation, for the desk: a priority-1 notice to each active holder of
   * `safety.escalations` (once per escalation, as `checkin.escalate` writes it) and the queue row
   * for `escalation.created`. Null when the escalation does not exist.
   */
  raised(id: string): Promise<EscalationWritten | null>;
}

/**
 * `escalation.created` and `escalation.updated` on MOD-00's admin hub, after the write commits
 * (plan §4.2). The row carries no name, number or place. The hub's stream filter does not match
 * scope yet (GAP-MOD01-20), so only global holders of `safety.escalations` receive them.
 */
export interface EscalationEvents {
  created(written: EscalationWritten): Promise<void>;
  updated(written: EscalationWritten): Promise<void>;
}
