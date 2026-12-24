import type { z } from 'zod';
import type {
  AnalyticsReportTab,
  AnalyticsReportCreateSchema,
  AnalyticsReportPatchSchema,
  AnalyticsReportSchema,
  AnalyticsScheduleCreateSchema,
  AnalyticsSchedulePatchSchema,
  AnalyticsScheduleSchema,
} from '@1minitman/contracts';
import type { AuditContext, QueuedExportRow, Scope } from '../../admin-access';

// A34 saved reports and scheduled exports (MOD-18-API-05, P-0955; MOD-18 plan §4.1, rules 11 and
// 18–20). Reports are their owner's to change; schedules are any `analytics.schedules.manage`
// holder's. The export and the runs are P-0965 and P-0956.

export const REPORTS_READ = 'analytics.read';
export const REPORTS_MANAGE = 'analytics.reports.manage';
export const SCHEDULES_MANAGE = 'analytics.schedules.manage';
export const ANALYTICS_EXPORT = 'analytics.export';

export interface ReportsActor {
  context: AuditContext;
  adminId: string;
}

export type Report = z.output<typeof AnalyticsReportSchema>;
export type Schedule = z.output<typeof AnalyticsScheduleSchema>;
type Body<T extends z.ZodType> = Omit<z.output<T>, 'reason'>;

export interface AnalyticsReports {
  reports(adminId: string): Promise<Report[]>;
  openReport(adminId: string, id: string): Promise<Report>;
  createReport(
    actor: ReportsActor,
    input: Body<typeof AnalyticsReportCreateSchema>,
  ): Promise<Report>;
  updateReport(
    actor: ReportsActor,
    id: string,
    input: Body<typeof AnalyticsReportPatchSchema>,
  ): Promise<Report>;
  deleteReport(actor: ReportsActor, id: string): Promise<void>;

  schedules(reportId?: string): Promise<Schedule[]>;
  createSchedule(
    actor: ReportsActor,
    input: Body<typeof AnalyticsScheduleCreateSchema>,
  ): Promise<Schedule>;
  updateSchedule(
    actor: ReportsActor,
    id: string,
    input: Body<typeof AnalyticsSchedulePatchSchema>,
  ): Promise<Schedule>;
  deleteSchedule(actor: ReportsActor, id: string): Promise<void>;

  /**
   * P-0965: queues a tab's CSV (module `A34`, kind `analytics`), with the admin's
   * `analytics.export` scopes kept in its filters (rule 13).
   */
  queueExport(
    actor: ReportsActor,
    scopes: readonly Scope[],
    input: { tab: AnalyticsReportTab; query: Record<string, unknown>; format: 'csv' },
  ): Promise<QueuedExportRow>;
}
