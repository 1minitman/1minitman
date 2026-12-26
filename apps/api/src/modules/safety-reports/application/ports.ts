import type {
  AdminReportDuplicateSchema,
  AdminReportEvidenceSchema,
  AdminReportListItemSchema,
  AdminReportListQuerySchema,
  AdminReportPageSchema,
  AdminReportResolveSchema,
  AdminReportSchema,
  AdminReportTriageSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { CaseActor } from '../../safety-cases';

// The ports of A14 reports (MOD-09-API-07, P-0491; TRX-283). The actor is A14's case actor: the
// audit context, the admin and their scopes for the route's permission.

export type ReportActor = CaseActor;

export type ReportListQuery = z.output<typeof AdminReportListQuerySchema>;
export type ReportTriageInput = z.output<typeof AdminReportTriageSchema>;
export type ReportResolveInput = z.output<typeof AdminReportResolveSchema>;
export type ReportDuplicateInput = z.output<typeof AdminReportDuplicateSchema>;
export type ReportView = z.input<typeof AdminReportSchema>;
/** A row of the list: no reporter and no `details` (P-1042 (TRX-818)). */
export type ReportListItem = z.input<typeof AdminReportListItemSchema>;
export type ReportPage = z.input<typeof AdminReportPageSchema>;
export type ReportEvidenceView = z.input<typeof AdminReportEvidenceSchema>;

/** A written report with the version its `ETag` carries: its `updated_at`, as the contract says. */
export interface VersionedReport {
  report: ReportView;
  version: string;
}

/** The A14 report service the routes call. */
export interface SafetyReports {
  list(actor: ReportActor, query: ReportListQuery): Promise<ReportPage>;
  /**
   * One report with its reporter and `details`, and its version (P-0653); 404 outside the actor's
   * scope. Each open writes `member.view` for every member it shows (P-1042 (TRX-818)).
   */
  get(actor: ReportActor, reportId: string): Promise<VersionedReport>;
  /** Triage under `If-Match`: `expected` is the version the admin read. */
  triage(
    actor: ReportActor,
    reportId: string,
    input: ReportTriageInput,
    expected: string,
  ): Promise<VersionedReport>;
  resolve(actor: ReportActor, reportId: string, input: ReportResolveInput): Promise<ReportView>;
  duplicate(actor: ReportActor, reportId: string, input: ReportDuplicateInput): Promise<ReportView>;
  /** Rule 16: the frozen evidence, opened with its audit row; nothing comes back without one. */
  openEvidence(actor: ReportActor, reportId: string): Promise<ReportEvidenceView>;
}
