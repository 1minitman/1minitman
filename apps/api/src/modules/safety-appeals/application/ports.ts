import type {
  AdminAppealDecideSchema,
  AdminAppealDetailSchema,
  AdminAppealEvidenceSchema,
  AdminAppealListQuerySchema,
  AdminAppealPageSchema,
} from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import type { z } from 'zod';
import type { AuditFn } from '../../admin-access';
import type { CaseActor } from '../../safety-cases';

// The ports of A16 appeals (MOD-09-API-08, P-0494; plan §4.3 rules 21–25; TRX-284).

export type AppealActor = CaseActor;
export type AppealListQuery = z.output<typeof AdminAppealListQuerySchema>;
export type AppealDecideInput = z.output<typeof AdminAppealDecideSchema>;
export type AppealDetailView = z.input<typeof AdminAppealDetailSchema>;
export type AppealPage = z.input<typeof AdminAppealPageSchema>;
export type AppealEvidenceView = z.input<typeof AdminAppealEvidenceSchema>;

/** The sanction an overturn lifts. */
export interface LiftRequest {
  appealId: string;
  caseId: string | null;
  memberId: string;
  restrictionId: string;
  kind: 'restricted' | 'suspended' | 'banned';
  /** The action row the restriction came from: the lift's row reverses it (rule 21). */
  reversesActionId: string | null;
  reason: string;
  /** P-0681: a ban's overturn applies these when its unban runs (rule 25). */
  decisionNote?: string | null;
  memberMessageKey?: string | null;
}

/** Lifted (its action row), or a ban's unban sent for its second admin (rule 25: 202). */
export type LiftResult =
  | {
      kind: 'lifted';
      actionId: string;
      /** P-0650: what waits for the appeal's commit (the account signal, billing); never rejects. */
      afterCommit?: () => Promise<void>;
    }
  | {
      kind: 'pending_approval';
      approvalId: string;
      expiresAt: string;
      /** P-0681: the request's announcement, after the decision's transaction commits. */
      afterCommit?: () => Promise<void>;
    };

/**
 * MOD-05's lift and unban commands (#395, #403), run in the appeal's transaction. Until they are on
 * `develop` the port is `unavailableLift`: 503 `dependency_unavailable` (GAP-MOD09-56).
 */
export interface LiftPort {
  /** `audit`: the appeal transaction's own audit (P-0650); a lift needs it. */
  lift(tx: Tx, actor: AppealActor, request: LiftRequest, audit?: AuditFn): Promise<LiftResult>;
}

/** The window a restriction kept a member out of what they paid for. */
export interface CreditWindow {
  memberId: string;
  restrictionId: string;
  startsAt: string;
  endsAt: string;
}

/**
 * Credit days after an overturned sanction (rule 25; master plan "Credit days after a lifted or
 * overturned sanction": a port, served by MOD-10-API-09 and `billing_credits`). `owedDays` says
 * how many paid days the window overlapped; `credit` books them. Until MOD-10's command exists
 * the port refuses to book (GAP-MOD09-57), so an overturn that owes days answers 503 and owed
 * credit is never lost (coordinator, 14 Dec 2026).
 */
export interface CreditPort {
  owedDays(tx: Tx, window: CreditWindow): Promise<number>;
  credit(tx: Tx, window: CreditWindow & { days: number; reason: string }): Promise<void>;
}

export type AppealDecided =
  | { kind: 'decided'; appeal: AppealDetailView }
  | { kind: 'pending_approval'; approvalId: string; expiresAt: string };

/** A16's store (infrastructure/appeal-store.ts): reads on the admin pool, writes audited. */
export interface AppealStore {
  list(actor: AppealActor, query: AppealListQuery, slaHours: number): Promise<AppealPage>;
  detail(actor: AppealActor, appealId: string, slaHours: number): Promise<AppealDetailView>;
  claim(
    actor: AppealActor,
    appealId: string,
    slaHours: number,
    timeoutMinutes: number,
  ): Promise<AppealDetailView>;
  decide(
    actor: AppealActor,
    appealId: string,
    input: AppealDecideInput,
    slaHours: number,
  ): Promise<AppealDecided>;
  evidence(
    actor: AppealActor,
    appealId: string,
    slaHours: number,
    idleMinutes: number,
  ): Promise<AppealEvidenceView>;
}
