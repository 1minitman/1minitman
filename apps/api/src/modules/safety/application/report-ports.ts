import type { REPORT_STATUSES, ReportCreate } from '@1minitman/contracts';
import type { ClosedConversation } from '@1minitman/db';

/**
 * Ports of reports (MOD-09-API-04, P-0486). One `ReportTx` is one member transaction: the report,
 * its evidence, its case, the trust signal and (rule 7) the block are written together or not at
 * all.
 */

/** What a subject resolves to for the caller; null when the caller cannot see it (404). */
export interface ResolvedSubject {
  reportedUserId: string;
  /** The call of a call report: its time and duration are frozen (rule 3). */
  callId?: string;
}

export interface ReportReason {
  severity: number;
  slaMinutes: number;
  isActive: boolean;
}

/** A screenshot the caller named: its owner, kind and status, or absent. */
export interface ScreenshotRow {
  id: string;
  ownedEvidence: boolean;
  status: string;
}

export interface FiledReport {
  id: string;
  publicRef: string;
  status: 'open';
}

export interface MyReportRow {
  id: string;
  public_ref: string;
  reason_key: string;
  reason_label_key: string;
  status: (typeof REPORT_STATUSES)[number];
  created_at: string;
  resolved_at: string | null;
  cursor_key: string;
}

export interface ReportTx {
  /**
   * Rule 1 and TRX-278: the member the subject belongs to, when the caller can see it. A member
   * who has blocked the caller hides every subject of theirs (the same null as an unknown one); a
   * member the caller blocked can still be reported.
   */
  resolveSubject(input: ReportCreate): Promise<ResolvedSubject | null>;
  reason(key: string): Promise<ReportReason | null>;
  screenshots(ids: readonly string[]): Promise<ScreenshotRow[]>;
  /** True when the caller takes part in a conversation with the reported member (GAP-MOD09-36). */
  hasConversationWith(reportedUserId: string): Promise<boolean>;
  insertReport(row: {
    reportedUserId: string;
    input: ReportCreate;
    includeMessages: boolean;
    severity: number;
    slaDueAt: Date;
  }): Promise<FiledReport>;
  /** 0100's `freeze_report_messages`: the number of messages frozen. */
  freezeMessages(reportId: string): Promise<number>;
  freezeCall(reportId: string, callId: string): Promise<void>;
  addScreenshots(reportId: string, mediaIds: readonly string[]): Promise<void>;
  /** Rule 5: joins the reported member's open report case, or opens one. Returns the case id. */
  openOrJoinCase(report: {
    id: string;
    reportedUserId: string;
    severity: number;
    slaDueAt: Date;
  }): Promise<string>;
  /** Rule 8: true when this is the caller's first money report about the member. */
  firstMoneyReportFrom(reportId: string, reportedUserId: string): Promise<boolean>;
  recordMoneySignal(reportId: string, reportedUserId: string): Promise<void>;
  /**
   * Rule 7: blocks the reported member in this transaction (P-0484's `blockMember`, then
   * MOD-08's `closeConversation` for each conversation a new block reaches). Returns what was
   * closed for good; inside the undo window that is nothing (TRX-004).
   */
  block(reportedUserId: string, surface: 'report'): Promise<ClosedConversation[]>;
}

export interface ReportStore {
  transaction<T>(memberId: string, run: (tx: ReportTx) => Promise<T>): Promise<T>;
  listMine(
    memberId: string,
    query: { limit: number; cursor?: string },
  ): Promise<{
    items: Omit<MyReportRow, 'id' | 'cursor_key'>[];
    next_cursor: string | null;
    prev_cursor: string | null;
    has_more: boolean;
  }>;
}
