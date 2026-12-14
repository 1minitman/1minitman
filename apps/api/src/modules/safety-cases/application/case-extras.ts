import type { CaseActor } from './ports';

// The watch, QA and age-check port beside the A14 case service (MOD-09-API-06b, P-0490;
// GAP-MOD09-06, TRX-282). The PostgreSQL adapters are `infrastructure/case-extras-store.ts` and
// `infrastructure/age-check-store.ts`.

/** A QA verdict as the contract takes it (`qa_reason` required to disagree, `ck_cases_qa`). */
export interface QaInput {
  verdict: 'agree' | 'disagree';
  qa_reason?: string;
}

/** Asking a possible minor for an age check (rule 19, [OD-33]). */
export interface AgeCheckRequestInput {
  reason_code: string;
  member_message_key: string;
}

/** An age check as the contract shows it (`AdminAgeCheck`). */
export interface AgeCheckView {
  id: string;
  case_id: string | null;
  status: 'open' | 'passed' | 'failed' | 'expired';
  due_at: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  decided_by: { admin_id: string; display_name: string } | null;
}

/** A short-lived signed link to the ID a member sent (`AdminAgeCheckDocument`). */
export interface AgeCheckDocumentView {
  url: string;
  mime_type: string;
  expires_at: string;
}

/** A decided age check, or a failed one whose ban waits for a second admin (202, rule 20). */
export type AgeCheckDecideAnswer =
  | { kind: 'decided'; ageCheck: AgeCheckView }
  | { kind: 'pending_approval'; approvalId: string; expiresAt: string };

/** Watch, QA and the age check on an A14 case, as the routes call them. */
export interface CaseExtras {
  /** Watch (`true`) or stop watching (`false`); audited `case.watch` or `case.unwatch` (rule 37). */
  watch(
    actor: CaseActor,
    caseId: string,
    watching: boolean,
  ): Promise<{ case_id: string; watching: boolean }>;
  /** A QA verdict (audited `case.qa`); the follow-up case's id when the verdict disagrees. */
  qa(actor: CaseActor, caseId: string, input: QaInput): Promise<{ followupCaseId: string | null }>;
  /** Opens an age check on the actor's claimed report case (audited `case.decide`). */
  requestAgeCheck(
    actor: CaseActor,
    caseId: string,
    input: AgeCheckRequestInput,
  ): Promise<AgeCheckView>;
  /** Passed shows the profile and hands the case back; failed bans through MOD-05. */
  decideAgeCheck(
    actor: CaseActor,
    ageCheckId: string,
    result: 'passed' | 'failed',
  ): Promise<AgeCheckDecideAnswer>;
  /** A signed link to the sent ID (audited `age_check.document.view`, the field names only). */
  openAgeCheckDocument(actor: CaseActor, ageCheckId: string): Promise<AgeCheckDocumentView>;
}
