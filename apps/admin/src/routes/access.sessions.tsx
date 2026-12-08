import {
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  ErrorState,
  LoadingRegion,
  Skeleton,
  Notice,
  Select,
  StatusBadge,
  useToast,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { formatDayTime } from '../auth/format';
import { deviceText, methodText, placeText, sessionLabel } from '../auth/session-text';
import { SignOutOthers } from '../auth/sign-out-others';
import { isStepUpCancelled, needsStepUp, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { dataTableLabels, errorStateLabels } from '../lib/labels';
import { call, problemMessage, problemOf } from '../lib/problem';
import { meQuery } from '../lib/session';
import { PageHeader } from '../shell/page-header';

// Admin spec A03 `/access/sessions` (MOD-01-ADM-02, slice 2). Every admin sees their own
// sessions; `admins.manage` shows everyone's, behind a fresh check (the list carries every
// admin's devices and networks), and `admins.sessions.revoke` ends them, with a reason. Rows
// name their admin (name and masked e-mail) and filter by status; "Sign out other sessions" ends
// the admin's own others at once. Search, the role, method and country filters and bulk ending
// of ticked rows are not served (GAP-MOD01-26, closed with those as decisions).
export const Route = createFileRoute('/access/sessions')({ component: Sessions });

const SEE_ALL = 'admins.manage';
const END_OTHERS = 'admins.sessions.revoke';
const PAGE_SIZE = 50;
/** The bounds of a reason in the contract (`AdminReasonSchema`). */
const REASON_MIN = 5;
const REASON_MAX = 2000;

const fetchOwn = () => call(api.GET('/admin/v1/me/sessions'));
type Status = 'live' | 'idle' | 'expired' | 'revoked';
const fetchAll = (query: { status?: Status; admin_id?: string; cursor?: string }) =>
  call(api.GET('/admin/v1/admin-sessions', { params: { query: { limit: PAGE_SIZE, ...query } } }));

type OwnSession = Awaited<ReturnType<typeof fetchOwn>>['items'][number];
type AnySession = Awaited<ReturnType<typeof fetchAll>>['items'][number];
interface Row {
  session: OwnSession | AnySession;
  /** Null in the own list, where every row is the signed-in admin's. */
  adminId: string | null;
  /** The admin's display name and masked e-mail; null in the own list. */
  adminName?: string;
  adminEmail?: string;
  mine: boolean;
  current: boolean;
}

const REVOKED: Record<string, MessageKey> = {
  sign_out: 'admin.sessions.status_revoked_sign_out',
  sign_out_others: 'admin.sessions.status_revoked_sign_out_others',
  password_changed: 'admin.sessions.status_revoked_password_changed',
  admin: 'admin.sessions.status_revoked_admin',
};
const statusText = ({ status, revoke_reason }: Row['session']) => {
  if (status === 'live') return t('admin.sessions.status_live');
  if (status === 'idle') return t('admin.sessions.status_idle');
  if (status === 'expired') return t('admin.sessions.status_expired');
  return t(REVOKED[revoke_reason ?? ''] ?? 'admin.sessions.status_revoked');
};
/** Names one row for a screen reader and for the confirmations: device, place, start. */
const rowLabel = ({ session }: Row) => sessionLabel(session);

type Ending =
  | { kind: 'own'; row: Row }
  | { kind: 'one'; row: Row }
  | { kind: 'all'; row: Row; adminId: string };

function Sessions() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const stepUp = useStepUp();
  const me = useQuery(meQuery).data;
  const holds = (key: string) => me?.permissions.some((item) => item.key === key) ?? false;
  const seesAll = holds(SEE_ALL);
  const endsOthers = holds(END_OTHERS);

  // Live only by default (admin spec A03); "any" sends no filter.
  const [status, setStatus] = useState<Status | 'any'>('live');
  const [adminId, setAdminId] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  const [ending, setEnding] = useState<Ending>();

  const own = useQuery({
    queryKey: ['me', 'sessions'],
    queryFn: fetchOwn,
    enabled: me !== undefined && !seesAll,
    retry: false,
  });
  const all = useQuery({
    queryKey: ['admin-sessions', { status, adminId, cursor }],
    queryFn: () =>
      fetchAll({
        ...(status === 'any' ? {} : { status }),
        ...(adminId ? { admin_id: adminId } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    enabled: seesAll,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const query = seesAll ? all : own;
  const gated = seesAll && all.isError && needsStepUp(all.error);

  const rows = useMemo<Row[]>(() => {
    if (!me) return [];
    if (seesAll) {
      return (all.data?.items ?? []).map((session) => ({
        session,
        adminId: session.admin_id,
        adminName: session.admin_display_name,
        adminEmail: session.admin_email_masked,
        mine: session.admin_id === me.admin.id,
        current: session.id === me.session.id,
      }));
    }
    return (own.data?.items ?? [])
      .filter((session) => status === 'any' || session.status === status)
      .map((session) => ({ session, adminId: null, mine: true, current: session.is_current }));
  }, [me, seesAll, all.data, own.data, status]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin-sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['me', 'sessions'] });
  };
  const failed = (error: unknown) => {
    // Closing "Confirm it's you" leaves the confirmation open, with the reason as typed.
    if (isStepUpCancelled(error)) return;
    const problem = problemOf(error);
    setEnding(undefined);
    toast.show({ tone: 'error', message: problemMessage(problem) });
    // Already ended, or gone: the list is out of date.
    if (problem.reason === 'illegal_state' || problem.reason === 'not_found') refresh();
  };
  const finished = (message: string) => {
    setEnding(undefined);
    toast.show({ message });
    refresh();
  };

  const ownKey = useActionKey();
  const oneKey = useActionKey();
  const allKey = useActionKey();
  const endOwn = useMutation({
    mutationFn: (id: string) =>
      ownKey.run({ id }, (header) =>
        call(
          api.DELETE('/admin/v1/me/sessions/{session_id}', {
            params: { path: { session_id: id }, header },
          }),
        ),
      ),
    onSuccess: () => finished(t('admin.sessions.ended_own')),
    onError: failed,
  });
  const endOne = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => {
      const body = { reason };
      return stepUp.run(
        () =>
          oneKey.run({ id, body }, (header) =>
            call(
              api.DELETE('/admin/v1/admin-sessions/{session_id}', {
                params: {
                  path: { session_id: id },
                  header,
                },
                body,
              }),
            ),
          ),
        t('admin.step_up.action_end_session'),
      );
    },
    onSuccess: () => finished(t('admin.sessions.ended')),
    onError: failed,
  });
  const endAll = useMutation({
    mutationFn: (body: { admin_id: string; reason: string }) =>
      stepUp.run(
        () =>
          allKey.run(body, (header) =>
            call(
              api.POST('/admin/v1/admin-sessions/revoke-all', {
                params: { header },
                body,
              }),
            ),
          ),
        t('admin.step_up.action_end_all_sessions'),
      ),
    onSuccess: ({ revoked }) =>
      finished(
        revoked > 0
          ? t('admin.sessions.ended_all', { count: revoked })
          : t('admin.sessions.ended_none'),
      ),
    onError: failed,
  });
  const busy = endOwn.isPending || endOne.isPending || endAll.isPending;

  const columns = useMemo<DataTableColumn<Row>[]>(
    () => [
      ...(seesAll
        ? [
            {
              id: 'admin',
              header: t('admin.sessions.column_admin'),
              priority: true,
              cell: (row: Row) =>
                row.mine ? (
                  <span className="font-bold">{t('admin.sessions.you')}</span>
                ) : (
                  <>
                    <span className="font-bold">{row.adminName}</span>
                    <span className="block text-body-sm break-all text-fg-2">{row.adminEmail}</span>
                  </>
                ),
            },
          ]
        : []),
      {
        id: 'device',
        header: t('admin.sessions.column_device'),
        priority: true,
        cell: (row: Row) => (
          <>
            <span className="font-bold">{deviceText(row.session)}</span>
            <span className="block text-body-sm text-fg-2">{methodText(row.session)}</span>
          </>
        ),
      },
      {
        id: 'last_active',
        header: t('admin.sessions.column_last_active'),
        cell: (row: Row) => (
          <span className="whitespace-nowrap tabular-nums">
            {formatDayTime(row.session.last_seen_at)}
          </span>
        ),
      },
      {
        id: 'started',
        header: t('admin.sessions.column_started'),
        cell: (row: Row) => (
          <span className="whitespace-nowrap text-fg-2 tabular-nums">
            {formatDayTime(row.session.created_at)}
          </span>
        ),
      },
      {
        id: 'network',
        header: t('admin.sessions.column_network'),
        cell: (row: Row) => (
          <>
            <span className="font-code text-body-sm">
              {row.session.ip ?? t('admin.sessions.network_unknown')}
            </span>
            {placeText(row.session) ? (
              <span className="block text-body-sm text-fg-2">{placeText(row.session)}</span>
            ) : null}
          </>
        ),
      },
      {
        id: 'status',
        header: t('admin.sessions.column_status'),
        priority: true,
        cell: (row: Row) => (
          <StatusBadge
            tone={row.session.status === 'live' ? 'success' : 'neutral'}
            form={row.session.status === 'idle' ? 'dashed' : 'soft'}
          >
            {statusText(row.session)}
          </StatusBadge>
        ),
      },
    ],
    [seesAll],
  );

  const rowActions = (row: Row) => {
    if (row.current)
      return <StatusBadge form="solid">{t('admin.sessions.this_session')}</StatusBadge>;
    const label = rowLabel(row);
    const live = row.session.status === 'live';
    const { adminId: owner } = row;
    return (
      <span className="flex flex-wrap justify-end gap-2">
        {live && (row.mine || endsOthers) ? (
          <Button
            variant="secondary"
            size="compact"
            aria-label={t('admin.sessions.end_label', { session: label })}
            data-testid="sessions.end"
            onClick={() => setEnding({ kind: row.mine ? 'own' : 'one', row })}
          >
            {t('admin.sessions.end')}
          </Button>
        ) : null}
        {owner && !row.mine && endsOthers ? (
          <Button
            variant="ghost"
            size="compact"
            aria-label={t('admin.sessions.end_all_label', { session: label })}
            data-testid="sessions.end-all"
            onClick={() => setEnding({ kind: 'all', row, adminId: owner })}
          >
            {t('admin.sessions.end_all')}
          </Button>
        ) : null}
        {owner && adminId === undefined ? (
          <Button
            variant="ghost"
            size="compact"
            aria-label={t('admin.sessions.only_admin_label', { session: label })}
            data-testid="sessions.only-admin"
            onClick={() => {
              setCursor(undefined);
              setAdminId(owner);
            }}
          >
            {t('admin.sessions.only_admin')}
          </Button>
        ) : null}
      </span>
    );
  };

  const reason = {
    label: t('admin.sessions.reason'),
    requirement: t('admin.sessions.reason_requirement'),
    minLength: REASON_MIN,
    maxLength: REASON_MAX,
    tooShortMessage: t('admin.sessions.reason_too_short', { min: REASON_MIN }),
    tooLongMessage: t('admin.sessions.reason_too_long', { max: REASON_MAX }),
  };
  const idleMinutes = me?.settings.session_idle_minutes;
  const page = seesAll ? all.data : undefined;
  const caption = !seesAll
    ? t('admin.sessions.caption_own')
    : adminId
      ? t('admin.sessions.caption_one_admin')
      : t('admin.sessions.caption_all');

  return (
    <>
      <PageHeader
        title={t('admin.sessions.title')}
        description={t(
          seesAll ? 'admin.sessions.description_all' : 'admin.sessions.description_own',
        )}
        actions={<SignOutOthers />}
      />

      {gated ? (
        <Notice
          tone="warning"
          title={t('admin.sessions.gate_title')}
          action={
            <Button
              data-testid="sessions.confirm"
              onClick={() =>
                void stepUp
                  .confirm(t('admin.step_up.action_see_sessions'))
                  .then(() => all.refetch())
                  .catch(() => undefined)
              }
            >
              {t('admin.step_up.title')}
            </Button>
          }
        >
          {t('admin.sessions.gate_body')}
        </Notice>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2">
            <label className="inline-flex items-center gap-2 text-body-sm font-bold">
              {t('admin.sessions.status_filter')}
              <Select
                value={status}
                data-testid="sessions.status"
                frameClassName="w-56"
                onChange={(event) => {
                  setCursor(undefined);
                  setStatus(event.target.value as Status | 'any');
                }}
              >
                <option value="live">{t('admin.sessions.status_live')}</option>
                <option value="idle">{t('admin.sessions.status_idle')}</option>
                <option value="expired">{t('admin.sessions.status_expired')}</option>
                <option value="revoked">{t('admin.sessions.status_revoked')}</option>
                <option value="any">{t('admin.sessions.status_any')}</option>
              </Select>
            </label>
            {adminId ? (
              <p className="flex flex-wrap items-center gap-2 text-body-sm" role="status">
                {t('admin.sessions.one_admin')}
                <Button
                  variant="secondary"
                  size="compact"
                  data-testid="sessions.show-everyone"
                  onClick={() => {
                    setCursor(undefined);
                    setAdminId(undefined);
                  }}
                >
                  {t('admin.sessions.show_everyone')}
                </Button>
              </p>
            ) : null}
          </div>

          {query.isPending ? (
            <LoadingRegion
              loading
              label={t('admin.common.loading')}
              skeleton={<Skeleton className="h-48 w-full" />}
            >
              {null}
            </LoadingRegion>
          ) : query.isError ? (
            <ErrorState
              title={t('admin.sessions.load_failed')}
              message={problemMessage(problemOf(query.error))}
              requestId={problemOf(query.error).requestId}
              onRetry={() => void query.refetch()}
              labels={errorStateLabels()}
            />
          ) : rows.length === 0 ? (
            <EmptyState title={t('admin.sessions.empty')} />
          ) : (
            <DataTable
              caption={caption}
              columns={columns}
              rows={rows}
              getRowId={(row) => row.session.id}
              getRowLabel={rowLabel}
              rowActions={rowActions}
              labels={dataTableLabels<Row>(PAGE_SIZE)}
              data-testid="sessions.table"
              {...(page && (page.next_cursor || page.prev_cursor)
                ? {
                    pager: {
                      summary: '',
                      hasPrevious: page.prev_cursor !== null,
                      hasNext: page.next_cursor !== null,
                      onPrevious: () => setCursor(page.prev_cursor ?? undefined),
                      onNext: () => setCursor(page.next_cursor ?? undefined),
                    },
                  }
                : {})}
            />
          )}
          {!seesAll && own.isSuccess && rows.every((row) => row.current) && rows.length > 0 ? (
            <p className="mt-4 text-body-sm text-fg-2" data-testid="sessions.only-this">
              {t('admin.sessions.only_this')}
            </p>
          ) : null}
          {idleMinutes ? (
            <p className="mt-4 text-caption text-fg-2">
              {t('admin.sessions.footnote', { minutes: idleMinutes })}
            </p>
          ) : null}
        </>
      )}

      <ConfirmDialog
        open={ending?.kind === 'own'}
        onOpenChange={(open) => {
          if (!open && !busy) setEnding(undefined);
        }}
        title={t('admin.sessions.end_own_title', {
          device: ending ? deviceText(ending.row.session) : '',
        })}
        description={t('admin.sessions.end_own_body')}
        destructive
        labels={{ confirm: t('admin.sessions.end_confirm'), cancel: t('admin.common.cancel') }}
        busy={endOwn.isPending}
        onConfirm={() => {
          if (ending?.kind === 'own') endOwn.mutate(ending.row.session.id);
        }}
      />
      <ConfirmDialog
        open={ending?.kind === 'one'}
        onOpenChange={(open) => {
          if (!open && !busy) setEnding(undefined);
        }}
        title={t('admin.sessions.end_title')}
        description={t('admin.sessions.end_body', { session: ending ? rowLabel(ending.row) : '' })}
        destructive
        reason={reason}
        labels={{ confirm: t('admin.sessions.end_confirm'), cancel: t('admin.common.cancel') }}
        busy={endOne.isPending}
        onConfirm={(text) => {
          if (ending?.kind === 'one') endOne.mutate({ id: ending.row.session.id, reason: text });
        }}
      />
      <ConfirmDialog
        open={ending?.kind === 'all'}
        onOpenChange={(open) => {
          if (!open && !busy) setEnding(undefined);
        }}
        title={t('admin.sessions.end_all_title')}
        description={t('admin.sessions.end_all_body')}
        destructive
        reason={reason}
        labels={{ confirm: t('admin.sessions.end_all_confirm'), cancel: t('admin.common.cancel') }}
        busy={endAll.isPending}
        onConfirm={(text) => {
          if (ending?.kind === 'all') endAll.mutate({ admin_id: ending.adminId, reason: text });
        }}
      />
    </>
  );
}
