// MOD-09-API-07 (P-0491, TRX-283): A14 reports triage, resolve and duplicate, and the frozen
// evidence viewer, beside MOD-09-API-06's cases (P-0487). The surface mounts these with its own
// registrar (`mountReportRoutes`), next to `mountSafetyCaseRoutes`.

export type {
  ReportActor,
  ReportEvidenceView,
  ReportPage,
  ReportView,
  SafetyReports,
  VersionedReport,
} from './application/ports';
export {
  APPLIED_ACTIONS,
  duplicateRefusal,
  EVIDENCE_READ,
  idleMinutes,
  isOpenReport,
  REPORT_CASE_KIND,
  REPORTS_ACTION,
  REPORTS_READ,
  reportVisible,
  snapshotCall,
  snapshotMessages,
  snapshotProfile,
} from './domain/reports';
export { mountReportRoutes, type ReportRoutesDeps } from './http/report-routes';
export {
  postgresSafetyReports,
  reportQueueCounts,
  reportScopeSql,
  reportView,
  type ReportStoreDeps,
} from './infrastructure/report-store';
