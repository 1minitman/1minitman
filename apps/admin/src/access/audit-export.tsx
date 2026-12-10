import {
  Button,
  DataTable,
  Dialog,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextArea,
  TextInput,
  resolveDateRange,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { auditTime, type AuditFilters } from '../lib/audit';
import {
  AUDIT_MODULE,
  EXPORT_FORMATS,
  exportBadge,
  exportBody,
  exportErrors,
  exportRefusal,
  isBuilding,
  rowsText,
  sizeText,
  type AdminExport,
  type ExportDraft,
  type ExportField,
} from '../lib/audit-export';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { dataTableLabels } from '../lib/labels';

// A07 export (MOD-01-ADM-05b), board A07d. The form asks for the two days, the format and a
// reason, carries the list's filters, and sends after "Confirm it's you" (rule 40). The file is
// built by `exports.admin.build`; "Your exports" reads the admin's own audit exports and reads
// them again every few seconds while one is being made (the ready bell has no stream event).
// Download asks the API for a link (24 h at most) after "Confirm it's you", then opens it.

const EXPORTS_PAGE_SIZE = 25;
const BUILDING_POLL_MS = 5_000;

export const myExportsQuery = queryOptions({
  queryKey: ['audit', 'exports'],
  queryFn: () =>
    call(
      api.GET('/admin/v1/exports', {
        params: { query: { module: AUDIT_MODULE, limit: EXPORTS_PAGE_SIZE } },
      }),
    ),
  retry: false,
});

/** Today in a time zone, as `YYYY-MM-DD`. */
const todayIn = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date());

const FIELD_ID: Record<ExportField, string> = {
  from: 'audit-export-from',
  to: 'audit-export-to',
  reason: 'audit-export-reason',
};

const FILTER_WORDS: Record<keyof AuditFilters, MessageKey> = {
  admin_id: 'admin.audit.filter_admin',
  actor_kind: 'admin.audit.filter_actor',
  action: 'admin.audit.filter_action',
  target_type: 'admin.audit.filter_target_type',
  target_id: 'admin.audit.filter_target_id',
  permission_key: 'admin.audit.filter_permission',
  approval_id: 'admin.audit.filter_approval',
  has_reason: 'admin.audit.filter_has_reason',
  q: 'admin.audit.filter_request',
};

/** Sends the export after "Confirm it's you", with one key while it is the same request. */
const useStartExport = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [key] = useState<ActionKey>(() => createActionKey());
  return useMutation({
    mutationFn: (body: ReturnType<typeof exportBody>) =>
      stepUp.run(
        () =>
          key.run(body, (header) =>
            call(api.POST('/admin/v1/audit/exports', { params: { header }, body })),
          ),
        t('admin.step_up.action_export_audit'),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['audit', 'exports'] }),
  });
};

/** Asks for a download link after "Confirm it's you", then opens it. */
const useDownload = () => {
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
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['audit', 'exports'] }),
  });
};

const refusalText = (failure: unknown) => {
  const known = exportRefusal(failure);
  return known ? t(known) : problemMessage(problemOf(failure));
};

/** "Export" and its dialog: the form, then what became of the export. */
export function ExportButton({ filters, timeZone }: { filters: AuditFilters; timeZone: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        onClick={() => setOpen(true)}
        data-testid="audit.export"
      >
        {t('admin.audit_export.open')}
      </Button>
      {open ? (
        <ExportDialog filters={filters} timeZone={timeZone} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function ExportDialog({
  filters,
  timeZone,
  onClose,
}: {
  filters: AuditFilters;
  timeZone: string;
  onClose: () => void;
}) {
  const today = todayIn(timeZone);
  const [draft, setDraft] = useState<ExportDraft>({
    from: today,
    to: today,
    format: 'csv',
    reason: '',
  });
  const [errors, setErrors] = useState<Partial<Record<ExportField, MessageKey>>>({});
  const start = useStartExport();
  const exports = useQuery({
    ...myExportsQuery,
    enabled: start.isSuccess,
    refetchInterval: (query) =>
      query.state.data?.items.some(isBuilding) ? BUILDING_POLL_MS : false,
  });
  const made = start.data
    ? (exports.data?.items.find((item) => item.id === start.data.id) ?? start.data)
    : undefined;
  const set = <K extends keyof ExportDraft>(key: K, value: ExportDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = exportErrors(draft);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const range = resolveDateRange(
      { preset: 'custom', from: draft.from, to: draft.to },
      new Date(),
      timeZone,
    );
    start.mutate(exportBody(draft, range, filters));
  };
  const filterList = (Object.keys(FILTER_WORDS) as (keyof AuditFilters)[]).flatMap((key) =>
    filters[key] ? [`${t(FILTER_WORDS[key])}: ${filters[key]}`] : [],
  );
  const failure = start.isError && !isStepUpCancelled(start.error) ? start.error : undefined;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('admin.audit_export.title')}
      closeLabel={t('admin.common.close')}
      data-testid="audit.export-dialog"
      footer={
        made ? (
          <Button variant="secondary" onClick={onClose} data-testid="audit.export-close">
            {t('admin.common.close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('admin.common.cancel')}
            </Button>
            <Button
              type="submit"
              form="audit-export-form"
              disabled={start.isPending}
              data-testid="audit.export-start"
            >
              {t('admin.audit_export.start')}
            </Button>
          </>
        )
      }
    >
      {made ? (
        <ExportOutcome item={made} />
      ) : (
        <form id="audit-export-form" noValidate onSubmit={submit} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id={FIELD_ID.from}
              label={t('admin.audit_export.from')}
              {...(errors.from ? { error: t(errors.from) } : {})}
            >
              {(control) => (
                <TextInput
                  {...control}
                  type="date"
                  value={draft.from}
                  max={today}
                  onChange={(event) => set('from', event.target.value)}
                  data-testid="audit.export-from"
                />
              )}
            </Field>
            <Field
              id={FIELD_ID.to}
              label={t('admin.audit_export.to')}
              {...(errors.to ? { error: t(errors.to) } : {})}
            >
              {(control) => (
                <TextInput
                  {...control}
                  type="date"
                  value={draft.to}
                  max={today}
                  onChange={(event) => set('to', event.target.value)}
                  data-testid="audit.export-to"
                />
              )}
            </Field>
          </div>
          <p className="text-body-sm text-fg-2">{t('admin.audit_export.range_hint')}</p>
          <Field label={t('admin.audit_export.format')}>
            {(control) => (
              <Select
                {...control}
                value={draft.format}
                onChange={(event) => set('format', event.target.value as ExportDraft['format'])}
                data-testid="audit.export-format"
              >
                {EXPORT_FORMATS.map((format) => (
                  <option key={format} value={format}>
                    {t(`admin.audit_export.format_${format}`)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <div data-testid="audit.export-filters">
            <p className="text-body-sm font-bold">{t('admin.audit_export.filters')}</p>
            <p className="text-body-sm text-fg-2">
              {filterList.length > 0 ? filterList.join(' · ') : t('admin.audit_export.no_filters')}
            </p>
          </div>
          <p className="text-body-sm text-fg-2">{t('admin.audit_export.hashes')}</p>
          <Field
            id={FIELD_ID.reason}
            label={t('admin.audit_export.reason')}
            requirement={t('admin.audit_export.required')}
            required
            counter={{ value: draft.reason, max: LIMITS.reason.max }}
            {...(errors.reason ? { error: t(errors.reason) } : {})}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={3}
                value={draft.reason}
                onChange={(event) => set('reason', event.target.value)}
                data-testid="audit.export-reason"
              />
            )}
          </Field>
          <p className="text-body-sm text-fg-2">{t('admin.audit_export.recorded')}</p>
          {failure ? (
            <div data-testid="audit.export-refusal">
              <Notice tone="error" title={refusalText(failure)} />
            </div>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}

/** Building, ready (with Download), failed or expired. */
function ExportOutcome({ item }: { item: AdminExport }) {
  const download = useDownload();
  const rows = rowsText(item.row_count);
  const size = sizeText(item.bytes);
  return (
    <div data-testid="audit.export-outcome" className="flex flex-col gap-3">
      {isBuilding(item) ? (
        <Notice tone="info" title={t('admin.audit_export.building_title')}>
          {t('admin.audit_export.building_body')}
        </Notice>
      ) : item.status === 'ready' ? (
        <Notice
          tone="success"
          title={t('admin.audit_export.ready_title')}
          action={
            <Button
              size="compact"
              disabled={download.isPending}
              onClick={() => download.mutate(item.id)}
              data-testid="audit.export-download"
            >
              {t('admin.audit_export.download')}
            </Button>
          }
        >
          {[rows, size, t('admin.audit_export.link_life')].filter(Boolean).join(' · ')}
        </Notice>
      ) : item.status === 'failed' ? (
        <Notice tone="error" title={t('admin.audit_export.failed_title')}>
          {t('admin.audit_export.failed_body')}
        </Notice>
      ) : (
        <Notice tone="warning" title={t('admin.audit_export.link_expired')} />
      )}
      {download.isError && !isStepUpCancelled(download.error) ? (
        <div data-testid="audit.export-download-refusal">
          <Notice tone="error" title={refusalText(download.error)} />
        </div>
      ) : null}
    </div>
  );
}

/** "Your exports": the admin's own audit exports, newest first, with Download when ready. */
export function MyExports({ timeZone }: { timeZone: string }) {
  const query = useQuery({
    ...myExportsQuery,
    refetchInterval: (state) =>
      state.state.data?.items.some(isBuilding) ? BUILDING_POLL_MS : false,
  });
  const download = useDownload();
  const items = query.data?.items ?? [];
  if (items.length === 0) return null;
  const columns: DataTableColumn<AdminExport>[] = [
    {
      id: 'created',
      header: t('admin.audit_export.column_created'),
      priority: true,
      cell: (item) => auditTime(item.created_at, timeZone).local,
    },
    {
      id: 'format',
      header: t('admin.audit_export.column_format'),
      cell: (item) => item.format.toUpperCase(),
    },
    {
      id: 'size',
      header: t('admin.audit_export.column_size'),
      cell: (item) =>
        [rowsText(item.row_count), sizeText(item.bytes)].filter(Boolean).join(' · ') || '—',
    },
    {
      id: 'status',
      header: t('admin.audit_export.column_status'),
      priority: true,
      cell: (item) => {
        const badge = exportBadge(item.status);
        return (
          <StatusBadge
            {...(badge.tone ? { tone: badge.tone } : {})}
            {...(badge.form ? { form: badge.form } : {})}
          >
            {badge.label}
          </StatusBadge>
        );
      },
    },
  ];
  return (
    <section aria-labelledby="audit-exports" className="mb-6" data-testid="audit.exports">
      <h2 id="audit-exports" className="mb-2 text-heading-sm font-bold">
        {t('admin.audit_export.mine_title')}
      </h2>
      {download.isError && !isStepUpCancelled(download.error) ? (
        <div className="mb-2" data-testid="audit.exports-refusal">
          <Notice tone="error" title={refusalText(download.error)} />
        </div>
      ) : null}
      <DataTable
        caption={t('admin.audit_export.mine_title')}
        columns={columns}
        rows={items}
        getRowId={(item) => item.id}
        getRowLabel={(item) => auditTime(item.created_at, timeZone).local}
        rowActions={(item) =>
          item.status === 'ready' ? (
            <Button
              variant="ghost"
              size="compact"
              disabled={download.isPending}
              onClick={() => download.mutate(item.id)}
              data-testid="audit.exports-download"
            >
              {t('admin.audit_export.download')}
            </Button>
          ) : null
        }
        labels={dataTableLabels<AdminExport>(EXPORTS_PAGE_SIZE)}
      />
    </section>
  );
}
