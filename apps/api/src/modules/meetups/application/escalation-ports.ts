import type {
  AdminEscalationAcknowledgeSchema,
  AdminEscalationDetailSchema,
  AdminEscalationRevealRequestSchema,
  AdminEscalationRevealSchema,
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
export type EscalationRevealRequest = z.output<typeof AdminEscalationRevealRequestSchema>;
export type EscalationReveal = z.output<typeof AdminEscalationRevealSchema>;

export interface EscalationActor {
  context: AuditContext;
  adminId: string;
  /** The admin's scopes of `safety.escalations`. */
  scopes: Scope[];
  /**
   * A number reveal only (P-1042 (TRX-818)): the admin's scopes of `users.pii.read`, which must
   * cover the member as well. Absent, a number is never revealed (404).
   */
  piiScopes?: Scope[];
}

/** What a desk write answers: the row as the queue shows it, and its country (event scope). */
export interface EscalationWritten {
  row: AdminEscalation;
  country: string | null;
  /** The member's city id, and who the escalation is assigned to: its stream scope (P-1236). */
  city: string | null;
  assignedAdminId: string | null;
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
  /**
   * Rule 24 (P-0588): the member's number, one contact's number, or the coarse area (two
   * decimals), with the reason; one audit row naming the field, never its value, and one reveal
   * row on the timeline. Refused (409) once resolved or a false alarm.
   */
  reveal(
    actor: EscalationActor,
    id: string,
    input: EscalationRevealRequest,
  ): Promise<EscalationReveal>;
}

/**
 * `escalation.created` and `escalation.updated` on MOD-00's admin hub, after the write commits
 * (plan §4.2). The row carries no name, number or place. Scoped by the escalation, so a holder of
 * `safety.escalations` receives it when A15's reads would show it to them (P-1236).
 */
export interface EscalationEvents {
  created(written: EscalationWritten): Promise<void>;
  updated(written: EscalationWritten): Promise<void>;
}
