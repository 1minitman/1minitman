import {
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Field,
  Notice,
  SegmentedControl,
  StatusBadge,
  TextInput,
  useGroupError,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { approvalQuery } from '../access/approval-queries';
import { useApprovalDecision } from '../access/approval-decision';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  useSent,
  ViewRequest,
} from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  askedWindow,
  bannerTexts,
  KINDS,
  kindLabel,
  LOCALES,
  maintenanceBody,
  maintenanceErrors,
  newMaintenanceDraft,
  openWindows,
  stateText,
  WHERE,
  whatText,
  whenText,
  whereLabel,
  whereText,
  windowState,
  type Kind,
  type Locale,
  type MaintenanceDraft,
  type MaintenanceField,
  type MaintenanceWindow,
} from '../lib/maintenance';
import { anyFieldError, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import { adminName, hoursLeft, shortId, type Approval } from '../lib/rbac';
import {
  isStepUpCancelled,
  maintenanceQuery,
  useBannerRows,
  useMaintenanceCreate,
  useMaintenanceRequests,
} from '../platform/config-queries';
import { platformCrumbs } from '../platform/flag-ui';
import { EndDialog } from '../platform/maintenance-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';
import { useValidSearch } from '../lib/route-search';

// Admin spec A31 `/platform/maintenance` (MOD-02-ADM-01c), board A31e: planned downtime and
// update prompts. Scheduling a window is a request a second admin approves; it exists only once
// approved (TRX-028), so a window waiting shows from its request (GAP-MOD02-48's rule), and its
// sender may cancel it. Ending a live or scheduled window is at once, with a reason, from a
// tablet up (Q17); scheduling needs 1024 px. The banner text's en/pcm/fr preview needs
// translation access (GAP-MOD02-56); the approver is named with `approvals.read`, else the
// request's short id (GAP-MOD02-58). `?end=` opens the end dialog (the header's "End now").

interface MaintenanceSearch {
  end?: string;
}

export const Route = createFileRoute('/platform/maintenance')({
  validateSearch: (raw: Record<string, unknown>): MaintenanceSearch =>
    typeof raw.end === 'string' && /^[0-9a-f-]{36}$/.test(raw.end) ? { end: raw.end } : {},
  component: Maintenance,
});

function Maintenance() {
  const { end } = useValidSearch(Route);
  const navigate = useNavigate();
  const wide = useMediaQuery('(min-width: 1024px)');
  const tablet = useMediaQuery('(min-width: 600px)');
  const { holds } = useHolds();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(maintenanceQuery(cursor));
  const mayChange = holds('config.maintenance');
  const windows = query.data?.items ?? [];
  const [ending, setEnding] = useState<string>();
  const endingId = ending ?? end;
  const closeEnd = () => {
    setEnding(undefined);
    if (end) void navigate({ to: '/platform/maintenance', search: {} });
  };

  return (
    <>
      <PageHeader
        title={t('admin.maintenance.title')}
        description={t('admin.maintenance.description')}
        crumbs={platformCrumbs({ label: t('admin.maintenance.title') })}
      />
      <Waiting />
      {query.isError ? (
        <LoadFailed
          title={t('admin.maintenance.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          {openWindows(windows).map((window) => (
            <OpenNotice
              key={window.id}
              window={window}
              onEnd={tablet && mayChange ? () => setEnding(window.id) : undefined}
            />
          ))}
          {wide && mayChange ? <ScheduleForm /> : null}
          {!wide ? <Notice className="mb-4" title={t('admin.maintenance.larger_screen')} /> : null}
          <Windows
            rows={windows}
            pager={
              query.data.next_cursor || query.data.prev_cursor
                ? {
                    summary: '',
                    hasPrevious: query.data.prev_cursor !== null,
                    hasNext: query.data.next_cursor !== null,
                    onPrevious: () => setCursor(query.data.prev_cursor ?? undefined),
                    onNext: () => setCursor(query.data.next_cursor ?? undefined),
                  }
                : undefined
            }
          />
        </>
      )}
      <EndDialog
        window={tablet && mayChange && endingId ? { id: endingId } : undefined}
        onClose={closeEnd}
      />
    </>
  );
}

/** Each window still waiting for approval, from its request; its sender may cancel it. */
function Waiting() {
  const { requests, onlyMine } = useMaintenanceRequests();
  const { names } = useAdminNames();
  if (requests.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="maintenance.pending">
      {requests.map((request) => (
        <WaitingNotice key={request.id} request={request} names={names} onlyMine={onlyMine} />
      ))}
    </div>
  );
}

function WaitingNotice({
  request,
  names,
  onlyMine,
}: {
  request: Approval;
  names: ReadonlyMap<string, string>;
  onlyMine: boolean;
}) {
  const { me } = useHolds();
  const decide = useApprovalDecision(request.id);
  const toast = useToast();
  const queryClient = useQueryClient();
  const asked = askedWindow(request.payload.after);
  const mine = request.requested_by === me?.admin.id;
  return (
    <Notice
      tone="info"
      title={t(
        onlyMine ? 'admin.maintenance.waiting_title_mine' : 'admin.maintenance.waiting_title',
      )}
      action={
        <span className="flex flex-wrap gap-2">
          <ViewRequest id={request.id} />
          {mine ? (
            <Button
              variant="secondary"
              size="compact"
              disabled={decide.isPending}
              onClick={() =>
                decide.mutate(
                  { verb: 'cancel', note: '' },
                  {
                    // P-1016 (A7): a refusal (already decided, 409 `not_pending`; 503) is said, and
                    // the waiting requests are read again either way, so a settled one goes.
                    onError: (error) =>
                      toast.show({ tone: 'error', message: problemMessage(problemOf(error)) }),
                    onSettled: () =>
                      void queryClient.invalidateQueries({ queryKey: ['maintenance'] }),
                  },
                )
              }
              data-testid="maintenance.cancel-request"
            >
              {t('admin.maintenance.cancel_request')}
            </Button>
          ) : null}
        </span>
      }
    >
      {t('admin.maintenance.waiting_sentence', {
        admin: adminName(request.requested_by, names),
        id: shortId(request.id),
        hours: hoursLeft(request.expires_at),
      })}
      {asked ? (
        <>
          {' '}
          ·{' '}
          {t('admin.maintenance.waiting_window', {
            what: whatText({ kind: asked.kind, read_only: asked.read_only }),
            where: whereText(asked.platforms),
            when: whenText({ starts_at: asked.starts_at, ends_at: asked.ends_at ?? null }),
          })}{' '}
          {t('admin.maintenance.waiting_start', { time: formatDayTime(asked.starts_at) })}
        </>
      ) : null}
    </Notice>
  );
}

/** A live or scheduled window: who approved it, and "End maintenance now". */
function OpenNotice({ window, onEnd }: { window: MaintenanceWindow; onEnd?: () => void }) {
  const live = windowState(window) === 'live';
  return (
    <Notice
      tone={live ? 'warning' : 'info'}
      className="mb-4"
      title={
        live
          ? t('admin.maintenance.live_title', {
              what: whatText(window),
              where: whereText(window.platforms),
            })
          : t('admin.maintenance.scheduled_title', {
              what: whatText(window),
              where: whereText(window.platforms),
            })
      }
      action={
        onEnd ? (
          <Button
            variant="destructive"
            size="compact"
            onClick={onEnd}
            data-testid="maintenance.end"
          >
            {t('admin.maintenance.end_action')}
          </Button>
        ) : undefined
      }
    >
      <span data-testid="maintenance.open">
        {live
          ? t('admin.maintenance.live_since', { time: formatDayTime(window.starts_at) })
          : whenText(window)}{' '}
        {window.approval_id ? <ApprovedBy approvalId={window.approval_id} /> : null}{' '}
        {t('admin.maintenance.end_no_approval')}
      </span>
    </Notice>
  );
}

/**
 * "Approved by Femi Ojo · apr_…3a91": the approver's name from the request with
 * `approvals.read` (GAP-MOD02-58), else the short id alone, linked to the request.
 */
function ApprovedBy({ approvalId }: { approvalId: string }) {
  const { holds } = useHolds();
  const { names } = useAdminNames();
  const allowed = holds('approvals.read');
  const request = useQuery({ ...approvalQuery(approvalId), enabled: allowed });
  const approver = request.data?.decided_by;
  const link = (
    <Link
      to="/access/approvals/$approvalId"
      params={{ approvalId }}
      className="font-mono underline"
    >
      {shortId(approvalId)}
    </Link>
  );
  return (
    <span data-testid="maintenance.approved-by">
      {allowed && approver
        ? t('admin.maintenance.approved_by', { admin: adminName(approver, names) })
        : t('admin.maintenance.approved')}{' '}
      {link}.
    </span>
  );
}

const FIELD_ID: Record<MaintenanceField, string> = {
  platforms: 'maintenance-where-ios',
  starts_at: 'maintenance-starts',
  ends_at: 'maintenance-ends',
  message_key: 'maintenance-message',
  status_page_url: 'maintenance-status',
  reason: 'maintenance-reason',
};

// P-1021 (X8): each field's name, for the API's refusal of it (the body's fields are the form's).
const FIELD_LABEL: Record<MaintenanceField, MessageKey> = {
  platforms: 'admin.maintenance.field_where',
  starts_at: 'admin.maintenance.field_starts',
  ends_at: 'admin.maintenance.field_ends',
  message_key: 'admin.maintenance.field_message',
  status_page_url: 'admin.maintenance.field_status',
  reason: 'admin.sessions.reason',
};
const SERVER_FIELDS = Object.fromEntries(
  Object.keys(FIELD_LABEL).map((field) => [field, field as MaintenanceField]),
);

/** The board's form: kind, where, when, read-only, banner text, status link, reason. */
function ScheduleForm() {
  const create = useMaintenanceCreate();
  const toast = useToast();
  const { sent, add } = useSent();
  const [draft, setDraft] = useState<MaintenanceDraft>(newMaintenanceDraft);
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  const errors = maintenanceErrors(draft);
  // P-1021 (X8): the fields the API refused (422 `validation`), under each until the form changes.
  const [server, setServer] = useState<Partial<Record<MaintenanceField, string>>>({});
  const change = (next: Partial<MaintenanceDraft>) => {
    setServer({});
    setDraft((was) => ({ ...was, ...next }));
  };
  const errorOf = (field: MaintenanceField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : server[field];
  };
  // P-1079 (TRX-855): the platforms error is tied to the platforms group.
  const platformsError = useGroupError(errorOf('platforms'));

  const submit = () => {
    setTried(true);
    setServer({});
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    create.mutate(maintenanceBody(draft), {
      onSuccess: (request) => {
        add([request]);
        setTried(false);
        setDraft(newMaintenanceDraft());
      },
      onError: (failure) => {
        if (isStepUpCancelled(failure)) return;
        const problem = problemOf(failure);
        // P-1021 (X8): a refused field is said under it, and the form keeps what was typed.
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
    <section
      className="mb-6 flex flex-col gap-4 rounded-md border border-border p-4"
      aria-labelledby="maintenance-new"
      data-testid="maintenance.form"
    >
      <h2 id="maintenance-new" className="text-heading-sm font-bold">
        {t('admin.maintenance.new_title')}
      </h2>
      <SentNotices sent={sent} />
      <ErrorSummary
        focused
        errors={
          tried && errors.length > 0
            ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
            : (Object.entries(server) as [MaintenanceField, string | undefined][]).flatMap(
                ([field, message]) => (message ? [{ id: FIELD_ID[field], message }] : []),
              )
        }
      />
      <SegmentedControl
        label={t('admin.maintenance.field_kind')}
        options={KINDS.map((value) => ({ value, label: kindLabel(value) }))}
        value={draft.kind}
        onChange={(kind: Kind) => change({ kind })}
        data-testid="maintenance.kind"
      />
      <fieldset className="flex flex-col gap-1" {...platformsError.group}>
        <legend className="font-bold">{t('admin.maintenance.field_where')}</legend>
        <span className="flex flex-wrap gap-4">
          {WHERE.map((where) => (
            <label key={where} className="flex items-center gap-2">
              <Checkbox
                id={`maintenance-where-${where}`}
                checked={draft.platforms.includes(where)}
                onChange={(event) =>
                  change({
                    platforms: event.target.checked
                      ? [...draft.platforms, where]
                      : draft.platforms.filter((item) => item !== where),
                  })
                }
                data-testid={`maintenance.where.${where}`}
              />
              {whereLabel(where)}
            </label>
          ))}
        </span>
        {errorOf('platforms') ? (
          <p id={platformsError.errorId} className="text-error">
            {errorOf('platforms')}
          </p>
        ) : null}
      </fieldset>
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          id={FIELD_ID.starts_at}
          label={t('admin.maintenance.field_starts')}
          requirement={t('admin.common.required')}
          required
          hint={t('admin.maintenance.zone_hint')}
          error={errorOf('starts_at')}
        >
          {(control) => (
            <TextInput
              {...control}
              type="datetime-local"
              value={draft.startsAt}
              onChange={(event) => change({ startsAt: event.target.value })}
              data-testid="maintenance.starts"
            />
          )}
        </Field>
        <Field
          id={FIELD_ID.ends_at}
          label={t('admin.maintenance.field_ends')}
          requirement={t('admin.common.optional')}
          hint={t('admin.maintenance.ends_hint')}
          error={errorOf('ends_at')}
        >
          {(control) => (
            <TextInput
              {...control}
              type="datetime-local"
              value={draft.endsAt}
              onChange={(event) => change({ endsAt: event.target.value })}
              data-testid="maintenance.ends"
            />
          )}
        </Field>
      </div>
      <label className="flex items-center gap-2">
        <Checkbox
          checked={draft.readOnly}
          onChange={(event) => change({ readOnly: event.target.checked })}
          data-testid="maintenance.read-only"
        />
        <span>
          <span className="font-bold">{t('admin.maintenance.field_read_only')}</span>{' '}
          <span className="text-fg-2">{t('admin.maintenance.read_only_hint')}</span>
        </span>
      </label>
      <Field
        id={FIELD_ID.message_key}
        label={t('admin.maintenance.field_message')}
        requirement={t('admin.common.required')}
        required
        hint={t('admin.maintenance.message_hint')}
        error={errorOf('message_key')}
      >
        {(control) => (
          <TextInput
            {...control}
            className="font-mono"
            value={draft.messageKey}
            onChange={(event) => change({ messageKey: event.target.value })}
            data-testid="maintenance.message"
          />
        )}
      </Field>
      <BannerPreview messageKey={draft.messageKey.trim()} />
      <Field
        id={FIELD_ID.status_page_url}
        label={t('admin.maintenance.field_status')}
        requirement={t('admin.common.optional')}
        error={errorOf('status_page_url')}
      >
        {(control) => (
          <TextInput
            {...control}
            type="url"
            className="font-mono"
            value={draft.statusPageUrl}
            onChange={(event) => change({ statusPageUrl: event.target.value })}
            data-testid="maintenance.status"
          />
        )}
      </Field>
      <ReasonField
        id={FIELD_ID.reason}
        value={draft.reason}
        onChange={(reason) => change({ reason })}
        error={errorOf('reason')}
      />
      <div className="flex flex-col gap-2">
        <span>
          <Button onClick={submit} disabled={create.isPending} data-testid="maintenance.send">
            {t('admin.maintenance.send')}
          </Button>
        </span>
        <p className="text-fg-2" data-testid="maintenance.send-why">
          {tried && errors.length > 0
            ? t('admin.maintenance.send_fix')
            : t('admin.maintenance.send_why')}
        </p>
      </div>
    </section>
  );
}

/**
 * "Banner preview": the key's text in en, pcm and fr, as the apps' start screen and the website
 * show it, for an admin with translation access (GAP-MOD02-56).
 */
function BannerPreview({ messageKey }: { messageKey: string }) {
  const { allowed, query } = useBannerRows(messageKey);
  const [locale, setLocale] = useState<Locale>('en');
  if (!messageKey) return null;
  if (!allowed) {
    return <p className="text-fg-2">{t('admin.maintenance.preview_needs_access')}</p>;
  }
  const texts = bannerTexts(query.data?.items ?? []);
  const shown = texts.find((item) => item.locale === locale);
  const ready = texts.filter((item) => item.ready).map((item) => item.locale);
  return (
    <section className="flex flex-col gap-2" aria-labelledby="maintenance-preview">
      <h3 id="maintenance-preview" className="font-bold">
        {t('admin.maintenance.preview_title')}
      </h3>
      <p className="text-fg-2" data-testid="maintenance.ready">
        {ready.length > 0
          ? t('admin.maintenance.preview_ready', { locales: ready.join(', ') })
          : t('admin.maintenance.preview_none_ready')}
      </p>
      <SegmentedControl
        label={t('admin.maintenance.preview_locale')}
        options={LOCALES.map((value) => ({ value, label: value }))}
        value={locale}
        onChange={setLocale}
        data-testid="maintenance.locale"
      />
      {shown?.text ? (
        <div className="grid gap-3 md:grid-cols-2" data-testid="maintenance.preview">
          <div className="rounded-md border border-border p-3">
            <p className="text-fg-2">{t('admin.maintenance.preview_app')}</p>
            <p className="font-bold">{shown.text}</p>
          </div>
          <div className="rounded-md border border-border p-3">
            <p className="text-fg-2">{t('admin.maintenance.preview_web')}</p>
            <p className="font-bold">{shown.text}</p>
          </div>
        </div>
      ) : (
        <p className="text-fg-2">{t('admin.maintenance.preview_missing')}</p>
      )}
      <p className="text-fg-2">{t('admin.maintenance.preview_note')}</p>
    </section>
  );
}

function Windows({
  rows,
  pager,
}: {
  rows: MaintenanceWindow[];
  pager: Parameters<typeof DataTable<MaintenanceWindow>>[0]['pager'];
}) {
  const { names, allowed: namesAllowed } = useAdminNames();
  const columns: DataTableColumn<MaintenanceWindow>[] = [
    {
      id: 'what',
      header: t('admin.maintenance.column_what'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-col">
          <span className="font-bold">{whatText(row)}</span>
          <span className="font-mono text-fg-2">{row.message_key}</span>
        </span>
      ),
    },
    {
      id: 'where',
      header: t('admin.maintenance.column_where'),
      cell: (row) => whereText(row.platforms),
    },
    { id: 'when', header: t('admin.maintenance.column_when'), cell: (row) => whenText(row) },
    {
      id: 'status',
      header: t('admin.maintenance.column_status'),
      priority: true,
      cell: (row) => (
        <StatusBadge form={windowState(row) === 'live' ? 'solid' : 'soft'}>
          {stateText(row)}
        </StatusBadge>
      ),
    },
    {
      id: 'by',
      header: t('admin.maintenance.column_by'),
      // GAP-MOD02-44's rule: a name only for an admin who may read admins.
      cell: (row) => (row.created_by && namesAllowed ? (names.get(row.created_by) ?? '') : ''),
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="maintenance-windows">
      <h2 id="maintenance-windows" className="text-heading-sm font-bold">
        {t('admin.maintenance.windows_title')}
      </h2>
      {rows.length === 0 ? (
        <EmptyState title={t('admin.maintenance.windows_empty')} />
      ) : (
        <DataTable
          caption={t('admin.maintenance.windows_caption', { shown: rows.length })}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => `${whatText(row)} ${whenText(row)}`}
          labels={dataTableLabels<MaintenanceWindow>(rows.length)}
          data-testid="maintenance.windows"
          {...(pager ? { pager } : {})}
        />
      )}
    </section>
  );
}
