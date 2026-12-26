import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  KeyValueList,
  Notice,
  SegmentedControl,
  TextInput,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { StepUpGate } from '../auth/step-up-gate';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { ErrorSummary, LoadFailed, Loading, ReasonField } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  currentRows,
  historyRows,
  impactText,
  platformName,
  PLATFORMS,
  previewQuery,
  versionBody,
  versionDraft,
  versionErrors,
  whatMembersSee,
  type AppVersion,
  type Platform,
  type VersionDraft,
  type VersionField,
} from '../lib/app-versions';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { anyFieldError, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import {
  appVersionsQuery,
  isStepUpCancelled,
  useSnoozeDays,
  useVersionCreate,
  versionPreviewQuery,
} from '../platform/config-queries';
import { platformCrumbs } from '../platform/flag-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/app-versions` (MOD-02-ADM-01b), board A31d: per platform the oldest
// version that still works and the newest in the stores, what members on each version see, and
// every rule ever saved. A new rule is a new row (append-only, no approval), behind "Confirm it's
// you". The board's device chart is left out (GAP-MOD02-50): the form's impact line comes from
// the preview. "Can snooze for N days" reads `app.recommended_update_snooze_days`
// (GAP-MOD02-51). The form carries the store link and the two optional fields the board lacks,
// filled from the rule in force (GAP-MOD02-52, 53). Adding a rule needs 1024 px (Q17).
export const Route = createFileRoute('/platform/app-versions')({ component: AppVersions });

function AppVersions() {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const query = useQuery(appVersionsQuery);
  const [adding, setAdding] = useState<Platform>();
  const rows = query.data ?? [];
  const current = currentRows(rows);
  const mayAdd = wide && holds('config.app_versions');
  const snooze = useSnoozeDays();

  return (
    <>
      <PageHeader
        title={t('admin.versions.title')}
        description={t('admin.versions.description')}
        crumbs={platformCrumbs({ label: t('admin.versions.title') })}
        actions={
          mayAdd && query.isSuccess ? (
            <Button onClick={() => setAdding('ios')} data-testid="versions.new">
              {t('admin.versions.new')}
            </Button>
          ) : undefined
        }
      />
      {query.isError ? (
        <LoadFailed
          title={t('admin.versions.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          {snooze.gated ? (
            <div className="mb-4">
              <StepUpGate action={t('admin.step_up.action_see_page')} onConfirmed={snooze.retry} />
            </div>
          ) : null}
          <div className="mb-6 grid gap-4 md:grid-cols-2">
            {PLATFORMS.map((platform) => (
              <PlatformCard key={platform} platform={platform} row={current[platform]} />
            ))}
          </div>
          <History rows={rows} />
          {!wide ? <Notice className="mt-4" title={t('admin.versions.larger_screen')} /> : null}
          {adding ? (
            <NewRule platform={adding} current={current} onClose={() => setAdding(undefined)} />
          ) : null}
        </>
      )}
    </>
  );
}

/** One platform's rule in force, and what members on each version see under it. */
function PlatformCard({ platform, row }: { platform: Platform; row: AppVersion | undefined }) {
  const snoozeDays = useSnoozeDays().days;
  const name = platformName(platform);
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      aria-labelledby={`versions-${platform}`}
      data-testid={`versions.card-${platform}`}
    >
      <h2 id={`versions-${platform}`} className="text-heading-sm font-bold">
        {name}
      </h2>
      {row ? (
        <>
          <p className="text-fg-2">
            {t('admin.versions.since', { time: formatDayTime(row.effective_at) })}
          </p>
          <KeyValueList
            items={[
              {
                id: 'min',
                label: t('admin.versions.field_min'),
                value: row.min_supported,
                code: true,
              },
              {
                id: 'latest',
                label: t('admin.versions.field_latest'),
                value: row.latest,
                code: true,
              },
              {
                id: 'runtime',
                label: t('admin.versions.field_runtime'),
                value: row.runtime_version ?? t('admin.versions.not_set'),
                code: row.runtime_version !== null,
              },
              {
                id: 'store',
                label: t('admin.versions.field_store'),
                value: row.store_url,
                code: true,
              },
              {
                id: 'notes',
                label: t('admin.versions.field_notes'),
                value: row.release_notes_key ?? t('admin.versions.not_set'),
                code: row.release_notes_key !== null,
              },
            ]}
          />
          <table className="w-full text-left" data-testid={`versions.see-${platform}`}>
            <caption className="mb-1 text-left font-bold">
              {t('admin.versions.see_title', { platform: name })}
            </caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">{t('admin.versions.see_column_version')}</th>
                <th scope="col">{t('admin.versions.see_column_what')}</th>
                <th scope="col">{t('admin.versions.see_column_why')}</th>
              </tr>
            </thead>
            <tbody>
              {whatMembersSee(row, snoozeDays).map((line) => (
                <tr key={line.versions} className="border-t border-border align-top">
                  <th scope="row" className="py-2 pr-3 font-mono font-normal">
                    {line.versions}
                  </th>
                  <td className="py-2 pr-3 font-bold">{line.what}</td>
                  <td className="py-2 text-fg-2">{line.why}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="text-fg-2">{t('admin.versions.no_rule')}</p>
      )}
    </section>
  );
}

function History({ rows }: { rows: readonly AppVersion[] }) {
  const { names, allowed: namesAllowed } = useAdminNames();
  const sorted = historyRows(rows);
  const columns: DataTableColumn<AppVersion>[] = [
    {
      id: 'platform',
      header: t('admin.versions.column_platform'),
      priority: true,
      cell: (row) => platformName(row.platform),
    },
    {
      id: 'min',
      header: t('admin.versions.field_min'),
      priority: true,
      cell: (row) => <span className="font-mono">{row.min_supported}</span>,
    },
    {
      id: 'latest',
      header: t('admin.versions.field_latest'),
      cell: (row) => <span className="font-mono">{row.latest}</span>,
    },
    {
      id: 'runtime',
      header: t('admin.versions.field_runtime'),
      cell: (row) => <span className="font-mono">{row.runtime_version ?? ''}</span>,
    },
    {
      id: 'effective',
      header: t('admin.versions.column_effective'),
      cell: (row) =>
        Date.parse(row.effective_at) > Date.now()
          ? t('admin.versions.scheduled', { time: formatDayTime(row.effective_at) })
          : formatDayTime(row.effective_at),
    },
    {
      id: 'by',
      header: t('admin.versions.column_by'),
      // GAP-MOD02-44's rule: a name only for an admin who may read admins.
      cell: (row) => (row.created_by && namesAllowed ? (names.get(row.created_by) ?? '') : ''),
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="versions-history">
      <h2 id="versions-history" className="text-heading-sm font-bold">
        {t('admin.versions.history_title')}
      </h2>
      {sorted.length === 0 ? (
        <EmptyState title={t('admin.versions.history_empty')} />
      ) : (
        <DataTable
          caption={t('admin.versions.history_caption', { count: sorted.length })}
          columns={columns}
          rows={sorted}
          getRowId={(row) => row.id}
          getRowLabel={(row) => `${platformName(row.platform)} ${row.min_supported}`}
          labels={dataTableLabels<AppVersion>(sorted.length)}
          data-testid="versions.history"
        />
      )}
    </section>
  );
}

const FIELD_ID: Record<VersionField, string> = {
  min_supported: 'version-min',
  latest: 'version-latest',
  store_url: 'version-store',
  release_notes_key: 'version-notes',
  runtime_version: 'version-runtime',
  effective_at: 'version-effective',
  download_mb: 'version-download',
  min_os_version: 'version-min-os',
  reason: 'version-reason',
};

type TextField = Exclude<VersionField, 'reason'>;
const TEXT_FIELDS: {
  field: TextField;
  draft: keyof VersionDraft;
  label: MessageKey;
  hint?: MessageKey;
  required?: boolean;
  type?: string;
  mono?: boolean;
}[] = [
  {
    field: 'effective_at',
    draft: 'effectiveAt',
    label: 'admin.versions.field_effective',
    hint: 'admin.versions.effective_hint',
    type: 'datetime-local',
  },
  {
    field: 'min_supported',
    draft: 'minSupported',
    label: 'admin.versions.field_min',
    required: true,
    mono: true,
  },
  {
    field: 'latest',
    draft: 'latest',
    label: 'admin.versions.field_latest',
    hint: 'admin.versions.latest_hint',
    required: true,
    mono: true,
  },
  {
    field: 'runtime_version',
    draft: 'runtimeVersion',
    label: 'admin.versions.field_runtime',
    mono: true,
  },
  {
    field: 'release_notes_key',
    draft: 'releaseNotesKey',
    label: 'admin.versions.field_notes_key',
    mono: true,
  },
  {
    field: 'store_url',
    draft: 'storeUrl',
    label: 'admin.versions.field_store',
    required: true,
    type: 'url',
    mono: true,
  },
  {
    field: 'download_mb',
    draft: 'downloadMb',
    label: 'admin.versions.field_download',
    hint: 'admin.versions.download_hint',
  },
  {
    field: 'min_os_version',
    draft: 'minOsVersion',
    label: 'admin.versions.field_min_os',
    mono: true,
  },
];

// P-1021 (X8): the API's body fields are the form's own, each with its name.
const FIELD_LABEL: Record<VersionField, MessageKey> = {
  ...(Object.fromEntries(TEXT_FIELDS.map((item) => [item.field, item.label])) as Record<
    Exclude<VersionField, 'reason'>,
    MessageKey
  >),
  reason: 'admin.sessions.reason',
};
const SERVER_FIELDS = Object.fromEntries(
  Object.keys(FIELD_LABEL).map((field) => [field, field as VersionField]),
);

/** "New version rule": a new row, filled from the platform's rule in force. */
function NewRule({
  platform,
  current,
  onClose,
}: {
  platform: Platform;
  current: Partial<Record<Platform, AppVersion>>;
  onClose: () => void;
}) {
  const create = useVersionCreate();
  const toast = useToast();
  const [draft, setDraft] = useState<VersionDraft>(() => versionDraft(platform, current[platform]));
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  const errors = versionErrors(draft);
  const asked = previewQuery(draft);
  const preview = useQuery({
    ...versionPreviewQuery(asked ?? { platform, min_supported: '0.0.0', latest: '0.0.0' }),
    enabled: asked !== undefined,
  });
  // P-1021 (X8): the fields the API refused (422 `validation`), under each until the form changes.
  const [server, setServer] = useState<Partial<Record<VersionField, string>>>({});
  const change = (next: Partial<VersionDraft>) => {
    setServer({});
    setDraft((was) => ({ ...was, ...next }));
  };
  const errorOf = (field: VersionField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : server[field];
  };

  const save = () => {
    setTried(true);
    setServer({});
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    create.mutate(versionBody(draft), {
      onSuccess: ({ version }) => {
        toast.show({
          tone: 'success',
          message: t('admin.versions.saved', {
            platform: platformName(version.platform),
            version: version.min_supported,
            time: formatDayTime(version.effective_at),
          }),
        });
        onClose();
      },
      onError: (failure) => {
        if (isStepUpCancelled(failure)) return;
        const problem = problemOf(failure);
        // P-1021 (X8): a refused field is said under it; the dialog stays open with what was typed.
        const fields = fieldErrorsOf(problem, SERVER_FIELDS, (field) => t(FIELD_LABEL[field]));
        if (anyFieldError(fields)) {
          setServer(fields);
          focusInvalid();
          return;
        }
        toast.show({ tone: 'error', message: problemMessage(problem) });
      },
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) onClose();
      }}
      title={t('admin.versions.new')}
      closeLabel={t('admin.common.close')}
      data-testid="versions.dialog"
      footer={
        <div className="flex flex-col items-end gap-2">
          <span className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={onClose} data-testid="versions.cancel">
              {t('admin.common.cancel')}
            </Button>
            <Button onClick={save} disabled={create.isPending} data-testid="versions.save">
              {t('admin.versions.save')}
            </Button>
          </span>
          <p className="text-fg-2" data-testid="versions.save-why">
            {tried && errors.length > 0
              ? t('admin.versions.save_fix')
              : t('admin.versions.save_why')}
          </p>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <ErrorSummary
          focused
          errors={
            tried && errors.length > 0
              ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
              : (Object.entries(server) as [VersionField, string | undefined][]).flatMap(
                  ([field, message]) => (message ? [{ id: FIELD_ID[field], message }] : []),
                )
          }
        />
        <SegmentedControl
          label={t('admin.versions.column_platform')}
          options={PLATFORMS.map((value) => ({ value, label: platformName(value) }))}
          value={draft.platform}
          onChange={(next) =>
            setDraft({ ...versionDraft(next, current[next]), reason: draft.reason })
          }
          data-testid="versions.platform"
        />
        {TEXT_FIELDS.map((item) => (
          <Field
            key={item.field}
            id={FIELD_ID[item.field]}
            label={t(item.label)}
            requirement={item.required ? t('admin.common.required') : t('admin.common.optional')}
            required={item.required}
            hint={
              item.field === 'latest' && draft.minSupported.trim()
                ? t('admin.versions.latest_hint', { version: draft.minSupported.trim() })
                : item.hint && item.field !== 'latest'
                  ? t(item.hint)
                  : undefined
            }
            error={errorOf(item.field)}
          >
            {(control) => (
              <TextInput
                {...control}
                type={item.type ?? 'text'}
                className={item.mono ? 'font-mono' : undefined}
                value={draft[item.draft]}
                onChange={(event) => change({ [item.draft]: event.target.value })}
                data-testid={`versions.${item.field}`}
              />
            )}
          </Field>
        ))}
        <p aria-live="polite" data-testid="versions.impact">
          {preview.data ? impactText(preview.data) : ''}
        </p>
        <ReasonField
          id={FIELD_ID.reason}
          value={draft.reason}
          onChange={(reason) => change({ reason })}
          error={errorOf('reason')}
        />
      </div>
    </Dialog>
  );
}
