import { Button, Notice } from '@1minitman/ui-web';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  exportRefusal,
  isBuilding,
  rowsText,
  sizeText,
  type AdminExport,
} from '../lib/audit-export';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey, type IdempotencyHeader } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// What every console export shares (rule 40): the request goes out after "Confirm it's you"
// with one Idempotency-Key while it is the same request; the file is an export job built by
// `exports.admin.build`; the caller's own exports of the module (`GET /exports?module=`) are read
// again every few seconds while one is being made (the ready bell has no stream event); Download
// asks for a link (24 h at most) after "Confirm it's you", then opens it. Used by the A07 audit
// export and the A05 matrix export.

export const EXPORTS_PAGE_SIZE = 25;
export const BUILDING_POLL_MS = 5_000;

/** The caller's own exports of one module (`A07`, `A05`), newest first. */
export const exportsQuery = (module: string) =>
  queryOptions({
    queryKey: ['exports', module],
    queryFn: () =>
      call(
        api.GET('/admin/v1/exports', {
          params: { query: { module, limit: EXPORTS_PAGE_SIZE } },
        }),
      ),
    retry: false,
  });

/** Sends an export after "Confirm it's you", with one key while it is the same request. */
export const useStartExport = <Body,>({
  module,
  action,
  send,
}: {
  module: string;
  /** The step-up sentence's action, "export the audit log". */
  action: string;
  send: (body: Body, header: IdempotencyHeader) => Promise<AdminExport>;
}) => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [key] = useState<ActionKey>(() => createActionKey());
  return useMutation({
    mutationFn: (body: Body) =>
      stepUp.run(() => key.run(body, (header) => send(body, header)), action),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['exports', module] }),
  });
};

/** The export just made, as the list reads it now (read again while it is being built). */
export const useMadeExport = (module: string, started: AdminExport | undefined) => {
  const exports = useQuery({
    ...exportsQuery(module),
    enabled: started !== undefined,
    refetchInterval: (query) =>
      query.state.data?.items.some(isBuilding) ? BUILDING_POLL_MS : false,
  });
  return started
    ? (exports.data?.items.find((item) => item.id === started.id) ?? started)
    : undefined;
};

/** Asks for a download link after "Confirm it's you", then opens it. */
export const useDownload = (module: string) => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keys] = useState(() => new Map<string, ActionKey>());
  return useMutation({
    mutationFn: async (exportId: string) => {
      const key = keys.get(exportId) ?? createActionKey();
      keys.set(exportId, key);
      const link = await stepUp.run(
        () =>
          key.run({ exportId }, (header) =>
            call(
              api.POST('/admin/v1/exports/{id}/download-link', {
                params: { path: { id: exportId }, header },
              }),
            ),
          ),
        t('admin.step_up.action_download_export'),
      );
      window.location.assign(link.url);
      return link;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['exports', module] }),
  });
};

/** The words for a refused export or download: a known refusal, else the problem with its id. */
export const refusalText = (failure: unknown) => {
  const known = exportRefusal(failure);
  return known ? t(known) : problemMessage(problemOf(failure));
};

/** Building, ready (with Download), failed or expired. */
export function ExportOutcome({
  item,
  module,
  testId,
  failedBody = 'admin.audit_export.failed_body',
}: {
  item: AdminExport;
  module: string;
  /** The prefix of the test ids, `audit.export`. */
  testId: string;
  failedBody?: MessageKey;
}) {
  const download = useDownload(module);
  const rows = rowsText(item.row_count);
  const size = sizeText(item.bytes);
  return (
    <div data-testid={`${testId}-outcome`} className="flex flex-col gap-3">
      {isBuilding(item) ? (
        <Notice live tone="info" title={t('admin.audit_export.building_title')}>
          {t('admin.audit_export.building_body')}
        </Notice>
      ) : item.status === 'ready' ? (
        <Notice
          live
          tone="success"
          title={t('admin.audit_export.ready_title')}
          action={
            <Button
              size="compact"
              disabled={download.isPending}
              onClick={() => download.mutate(item.id)}
              data-testid={`${testId}-download`}
            >
              {t('admin.audit_export.download')}
            </Button>
          }
        >
          {[rows, size, t('admin.audit_export.link_life')].filter(Boolean).join(' · ')}
        </Notice>
      ) : item.status === 'failed' ? (
        <Notice tone="error" title={t('admin.audit_export.failed_title')}>
          {t(failedBody)}
        </Notice>
      ) : (
        <Notice live tone="warning" title={t('admin.audit_export.link_expired')} />
      )}
      {download.isError && !isStepUpCancelled(download.error) ? (
        <div data-testid={`${testId}-download-refusal`}>
          <Notice tone="error" title={refusalText(download.error)} />
        </div>
      ) : null}
    </div>
  );
}
