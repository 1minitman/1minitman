import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import {
  normaliseRef,
  reportEtag,
  type AdminReport,
  type AdminReportListItem,
} from '../lib/reports';

// A14's report writes (MOD-09-ADM-02, P-0791; rule 18): triage, resolve and duplicate, each with
// the admin's reason and an Idempotency-Key, through step-up when asked. A triage names the
// version it read (412 `precondition_failed` offers the latest); a resolved report is 409
// `illegal_state`. Each answer reads the report again.

export type ReportOutcome = 'done' | 'stale' | 'refused' | 'kept' | 'cancelled';

export const useReportActions = (report: AdminReport) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['safety'] });

  const run = async (
    label: string,
    body: Record<string, unknown>,
    send: (header: Record<string, string>) => Promise<unknown>,
    done: string,
  ): Promise<ReportOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      await stepUp.run(() => key.run(body, send), label);
      await refresh();
      toast.show({ tone: 'success', message: done });
      return 'done';
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled';
      const problem = problemOf(error);
      if (problem.reason === 'precondition_failed') return 'stale';
      if (problem.reason === 'illegal_state') {
        toast.show({ tone: 'error', message: t('admin.reports.refused_state') });
        await refresh();
        return 'refused';
      }
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return 'kept';
    } finally {
      setBusy(false);
    }
  };

  const path = { id: report.id };
  const triage = (body: Record<string, unknown>) =>
    run(
      t('admin.reports.triage'),
      body,
      (header) =>
        call(
          api.PATCH('/admin/v1/reports/{id}', {
            params: { path, header: { ...header, 'if-match': reportEtag(report) } },
            body,
          } as never),
        ),
      t('admin.reports.triaged'),
    );

  const resolve = (body: {
    resolution: 'actioned' | 'dismissed';
    resolution_code: string;
    reason: string;
  }) =>
    run(
      t('admin.reports.resolve'),
      body,
      (header) =>
        call(
          api.POST('/admin/v1/reports/{id}/resolve', { params: { path, header }, body } as never),
        ),
      t('admin.reports.resolved'),
    );

  /**
   * The primary is found by its reference; an unknown one, or this report itself (P-0830), is said
   * before anything is sent.
   */
  const duplicate = async (
    primaryRef: string,
    reason: string,
  ): Promise<ReportOutcome | 'no_primary' | 'self'> => {
    const ref = normaliseRef(primaryRef);
    if (!ref) return 'no_primary';
    if (ref === report.public_ref) return 'self';
    let primaryId: string | undefined;
    try {
      const page = (await call(
        api.GET('/admin/v1/reports', { params: { query: { public_ref: ref } as never } }),
      )) as { items: AdminReportListItem[] };
      primaryId = page.items.find((item) => item.public_ref === ref)?.id;
    } catch (error) {
      toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
      return 'kept';
    }
    if (!primaryId) return 'no_primary';
    const body = { primary_report_id: primaryId, reason: reason.trim() };
    return run(
      t('admin.reports.duplicate'),
      body,
      (header) =>
        call(
          api.POST('/admin/v1/reports/{id}/duplicate', { params: { path, header }, body } as never),
        ),
      t('admin.reports.duplicated'),
    );
  };

  return { triage, resolve, duplicate, busy };
};
