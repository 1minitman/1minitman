import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextInput,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  ViewRequest,
  useSent,
  type SentRequest,
} from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import {
  algorithmLabel,
  ifDownText,
  lockoutText,
  limitText,
  rateLimitBody,
  rateLimitDraft,
  rateLimitErrors,
  requestChangeText,
  scopeLabel,
  secondsHint,
  type RateLimit,
  type RateLimitDraft,
  type RateLimitField,
} from '../lib/rate-limits';
import { adminName, hoursLeft, shortId, type Approval } from '../lib/rbac';
import { isStepUpCancelled } from '../platform/config-queries';
import { PendingBadge } from '../platform/flag-ui';
import {
  rateLimitQuery,
  rateLimitsQuery,
  useRateLimitRequests,
  useRateLimitWrite,
} from '../platform/network-queries';
import { PageHeader } from '../shell/page-header';
import type { Crumb } from '../shell/page-title';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/rate-limits` (MOD-02-ADM-02a), board A31f: every policy the API
// enforces, with how it is counted, its limit and lockout, the routes it covers and its status.
// A change to the limit, window, lockout or what happens when the limiter is down (`fail_closed`,
// P-1056) is a request a second admin approves (GAP-MOD02-26), sent with the policy's version and
// behind "Confirm it's you". The board's hit counts are MOD-17's (GAP-MOD02-63); the on-off switch
// stays read-only (GAP-MOD02-65). Editing needs 1024 px (Q17).

export const Route = createFileRoute('/platform/rate-limits')({ component: RateLimits });

/** "Network & Security ›", as on the board. */
const crumbs = (): Crumb[] => [
  { label: t('admin.nav.group_network_and_security'), to: '/network' },
  { label: t('admin.rate_limits.title') },
];

function RateLimits() {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const query = useQuery(rateLimitsQuery);
  const [editing, setEditing] = useState<string>();
  const { sent, add } = useSent();
  const canEdit = wide && holds('security.rate_limits');

  return (
    <>
      <PageHeader
        title={t('admin.rate_limits.title')}
        description={t('admin.rate_limits.description')}
        crumbs={crumbs()}
      />
      <SentNotices sent={sent} />
      {query.isError ? (
        <LoadFailed
          title={t('admin.rate_limits.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          <RequestNotices rows={query.data} />
          <PolicyTable rows={query.data} onEdit={canEdit ? setEditing : undefined} />
        </>
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.rate_limits.larger_screen')} /> : null}
      {editing !== undefined ? (
        <EditDialog
          policyKey={editing}
          onClose={() => setEditing(undefined)}
          onSent={(request) => {
            add([request]);
            setEditing(undefined);
          }}
        />
      ) : null}
    </>
  );
}

/** Each change still waiting: the policy, the change in words, who sent it and when it expires. */
function RequestNotices({ rows }: { rows: readonly RateLimit[] }) {
  const { requests, onlyMine } = useRateLimitRequests();
  const { names } = useAdminNames();
  if (requests.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="rate-limits.pending">
      {requests.map((request: Approval) => {
        const row = rows.find((item) => item.key === request.target_id);
        const change = row ? requestChangeText(row, request.payload) : '';
        return (
          <Notice
            key={request.id}
            tone="warning"
            title={t(onlyMine ? 'admin.flags.pending_title_mine' : 'admin.flags.pending_title')}
            action={<ViewRequest id={request.id} />}
          >
            <span className="font-mono">{request.target_id}</span>
            {change ? ` ${change}` : ''} ·{' '}
            {t('admin.flags.pending_sentence', {
              admin: adminName(request.requested_by, names),
              hours: hoursLeft(request.expires_at),
            })}{' '}
            · <span className="font-mono">{shortId(request.id)}</span>
          </Notice>
        );
      })}
    </div>
  );
}

function PolicyTable({
  rows,
  onEdit,
}: {
  rows: readonly RateLimit[];
  onEdit: ((key: string) => void) | undefined;
}) {
  const { pendingFor } = useRateLimitRequests();
  const columns: DataTableColumn<RateLimit>[] = [
    {
      id: 'policy',
      header: t('admin.rate_limits.column_policy'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-col gap-0.5">
          {onEdit ? (
            <button
              type="button"
              className="self-start font-mono font-bold break-all underline"
              onClick={() => onEdit(row.key)}
              aria-label={t('admin.rate_limits.edit_label', { key: row.key })}
              data-testid="rate-limits.open"
            >
              {row.key}
            </button>
          ) : (
            <span className="font-mono font-bold break-all">{row.key}</span>
          )}
          <span className="text-fg-2">{row.description}</span>
        </span>
      ),
    },
    {
      id: 'scope',
      header: t('admin.rate_limits.column_scope'),
      cell: (row) => scopeLabel(row.scope),
    },
    {
      id: 'limit',
      header: t('admin.rate_limits.column_limit'),
      priority: true,
      cell: (row) => limitText(row.max_requests, row.window_seconds),
    },
    {
      id: 'lockout',
      header: t('admin.rate_limits.column_lockout'),
      cell: (row) => lockoutText(row.lockout_seconds),
    },
    {
      id: 'if_down',
      header: t('admin.rate_limits.column_if_down'),
      cell: (row) => ifDownText(row.fail_closed),
    },
    {
      id: 'applies',
      header: t('admin.rate_limits.column_applies'),
      cell: (row) => <span className="font-mono text-body-sm break-all">{row.applies_to}</span>,
    },
    {
      id: 'status',
      header: t('admin.rate_limits.column_status'),
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1">
          <StatusBadge form={row.is_active ? 'solid' : 'soft'}>
            {t(row.is_active ? 'admin.rate_limits.status_active' : 'admin.rate_limits.status_off')}
          </StatusBadge>
          {pendingFor(row.key).length > 0 ? <PendingBadge /> : null}
        </span>
      ),
    },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.rate_limits.empty')} />;
  return (
    <DataTable
      caption={t('admin.rate_limits.caption', { count: rows.length })}
      columns={columns}
      rows={[...rows]}
      getRowId={(row) => row.key}
      getRowLabel={(row) => row.key}
      labels={dataTableLabels<RateLimit>(rows.length)}
      data-testid="rate-limits.table"
    />
  );
}

const FIELD_ID: Record<RateLimitField, string> = {
  max_requests: 'rate-limit-max',
  window_seconds: 'rate-limit-window',
  lockout_seconds: 'rate-limit-lockout',
  fail_closed: 'rate-limit-if-down',
  reason: 'rate-limit-reason',
};

/**
 * "Edit <policy>": the policy read with its version, then the three numbers, what happens when the
 * limiter is down, and a reason.
 */
function EditDialog({
  policyKey,
  onClose,
  onSent,
}: {
  policyKey: string;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const query = useQuery(rateLimitQuery(policyKey));
  const write = useRateLimitWrite();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !write.isPending) onClose();
      }}
      title={t('admin.rate_limits.edit_title', { key: policyKey })}
      closeLabel={t('admin.common.close')}
      data-testid="rate-limits.editor"
    >
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        problemOf(query.error).reason === 'not_found' ? (
          <Notice tone="error" title={t('admin.rate_limits.not_found')} />
        ) : (
          <LoadFailed
            title={t('admin.rate_limits.load_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )
      ) : (
        <EditForm
          key={query.data.etag}
          row={query.data.row}
          etag={query.data.etag}
          write={write}
          onClose={onClose}
          onSent={onSent}
        />
      )}
    </Dialog>
  );
}

function EditForm({
  row,
  etag,
  write,
  onClose,
  onSent,
}: {
  row: RateLimit;
  etag: string;
  write: ReturnType<typeof useRateLimitWrite>;
  onClose: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState<RateLimitDraft>(() => rateLimitDraft(row));
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  const errors = rateLimitErrors(row, draft);
  const errorOf = (field: RateLimitField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const set = (field: Exclude<keyof RateLimitDraft, 'fail_closed'>) => (value: string) =>
    setDraft((current) => ({ ...current, [field]: value }));

  const submit = () => {
    setTried(true);
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    write.mutate(
      { key: row.key, etag, body: rateLimitBody(row, draft) },
      {
        onSuccess: onSent,
        onError: (failure) => {
          if (isStepUpCancelled(failure)) return;
          const problem = problemOf(failure);
          toast.show({
            tone: 'error',
            message:
              problem.reason === 'precondition_failed'
                ? t('admin.rate_limits.refused_changed')
                : problemMessage(problem),
          });
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-fg-2">
        {t('admin.rate_limits.edit_intro', { scope: scopeLabel(row.scope) })}{' '}
        <span className="font-mono">{row.applies_to}</span>
      </p>
      <LastChange row={row} />
      <ErrorSummary
        focused
        errors={
          tried
            ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
            : []
        }
      />
      <Field
        id={FIELD_ID.max_requests}
        label={t('admin.rate_limits.field_max')}
        requirement={t('admin.common.required')}
        required
        hint={t('admin.rate_limits.hint_now', { value: row.max_requests.toLocaleString('en-US') })}
        error={errorOf('max_requests')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={draft.max_requests}
            onChange={(event) => set('max_requests')(event.target.value)}
            data-testid="rate-limits.max"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.window_seconds}
        label={t('admin.rate_limits.field_window')}
        requirement={t('admin.common.required')}
        required
        hint={secondsHint(draft.window_seconds, row.window_seconds)}
        error={errorOf('window_seconds')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={draft.window_seconds}
            onChange={(event) => set('window_seconds')(event.target.value)}
            data-testid="rate-limits.window"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.lockout_seconds}
        label={t('admin.rate_limits.field_lockout')}
        hint={secondsHint(draft.lockout_seconds, row.lockout_seconds)}
        error={errorOf('lockout_seconds')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={draft.lockout_seconds}
            onChange={(event) => set('lockout_seconds')(event.target.value)}
            data-testid="rate-limits.lockout"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.fail_closed}
        label={t('admin.rate_limits.column_if_down')}
        hint={t('admin.rate_limits.hint_now', { value: ifDownText(row.fail_closed) })}
      >
        {(control) => (
          <Select
            {...control}
            value={draft.fail_closed ? 'refuse' : 'allow'}
            onChange={(event) =>
              setDraft((current) => ({ ...current, fail_closed: event.target.value === 'refuse' }))
            }
            data-testid="rate-limits.if-down"
          >
            <option value="allow">{ifDownText(false)}</option>
            <option value="refuse">{ifDownText(true)}</option>
          </Select>
        )}
      </Field>
      <p>
        <span className="font-bold">{t('admin.rate_limits.field_method')}</span>{' '}
        {algorithmLabel(row.algorithm)}
      </p>
      <p className="text-fg-2">{t('admin.rate_limits.numbers_rule')}</p>
      <ReasonField
        id={FIELD_ID.reason}
        value={draft.reason}
        onChange={set('reason')}
        error={errorOf('reason')}
      />
      <span className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={onClose} data-testid="rate-limits.cancel">
          {t('admin.common.cancel')}
        </Button>
        <Button onClick={submit} disabled={write.isPending} data-testid="rate-limits.send">
          {t('admin.rate_limits.send')}
        </Button>
      </span>
    </div>
  );
}

/**
 * When the policy last changed, and through which request: the request's link for an admin
 * who may read approvals, else the date alone (GAP-MOD02-64).
 */
function LastChange({ row }: { row: RateLimit }) {
  const { holds } = useHolds();
  return (
    <p className="text-fg-2" data-testid="rate-limits.last-change">
      {t('admin.rate_limits.last_changed', { date: formatDayTime(row.updated_at) })}
      {row.approval_id !== null && holds('approvals.read') ? (
        <>
          {' · '}
          <Link
            to="/access/approvals/$approvalId"
            params={{ approvalId: row.approval_id }}
            className="font-mono underline"
          >
            {t('admin.rate_limits.through_request', { id: shortId(row.approval_id) })}
          </Link>
        </>
      ) : null}
    </p>
  );
}
