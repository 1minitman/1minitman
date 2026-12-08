import {
  Button,
  ConfirmDialog,
  DataTable,
  ErrorState,
  LoadingRegion,
  Skeleton,
  StatusBadge,
  useToast,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { dataTableLabels, errorStateLabels } from '../lib/labels';
import { call, problemMessage, problemOf } from '../lib/problem';
import { formatDayTime } from './format';
import { deviceText, methodText, placeText, sessionLabel } from './session-text';
import { SignOutOthers } from './sign-out-others';

// Admin spec A03 on "Your security" (board A02d, "Where you're signed in"): the admin's own
// live sessions, and ending any but this one. The API takes no reason for an own session and
// asks for no fresh check; "Sign out other sessions" ends all the others at once. Ended sessions
// are on `/access/sessions`.

/** The query `/access/sessions` reads too, so ending a session on either page updates both. */
const OWN_SESSIONS = ['me', 'sessions'] as const;
const fetchOwn = () => call(api.GET('/admin/v1/me/sessions'));
type OwnSession = Awaited<ReturnType<typeof fetchOwn>>['items'][number];

export const OwnSessions = ({ idleMinutes }: { idleMinutes: number | null | undefined }) => {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [ending, setEnding] = useState<OwnSession>();
  const endKey = useActionKey();

  const sessions = useQuery({ queryKey: OWN_SESSIONS, queryFn: fetchOwn, retry: false });
  const live = useMemo(
    () => (sessions.data?.items ?? []).filter((session) => session.status === 'live'),
    [sessions.data],
  );
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: OWN_SESSIONS });
    void queryClient.invalidateQueries({ queryKey: ['admin-sessions'] });
  };

  const end = useMutation({
    mutationFn: (id: string) =>
      endKey.run({ id }, (header) =>
        call(
          api.DELETE('/admin/v1/me/sessions/{session_id}', {
            params: { path: { session_id: id }, header },
          }),
        ),
      ),
    onSuccess: () => {
      setEnding(undefined);
      toast.show({ message: t('admin.sessions.ended_own') });
      refresh();
    },
    onError: (error) => {
      const problem = problemOf(error);
      setEnding(undefined);
      toast.show({ tone: 'error', message: problemMessage(problem) });
      // Already ended, or gone: the list is out of date.
      if (problem.reason === 'illegal_state' || problem.reason === 'not_found') refresh();
    },
  });

  const columns = useMemo<DataTableColumn<OwnSession>[]>(
    () => [
      {
        id: 'device',
        header: t('admin.security.sessions_device'),
        priority: true,
        cell: (session) => <span className="font-bold">{deviceText(session)}</span>,
      },
      {
        id: 'method',
        header: t('admin.security.sessions_method'),
        cell: (session) => methodText(session),
      },
      {
        id: 'network',
        header: t('admin.sessions.column_network'),
        cell: (session) => (
          <>
            <span className="font-code text-body-sm">
              {session.ip ?? t('admin.sessions.network_unknown')}
            </span>
            {placeText(session) ? (
              <span className="block text-body-sm text-fg-2">{placeText(session)}</span>
            ) : null}
          </>
        ),
      },
      {
        id: 'started',
        header: t('admin.sessions.column_started'),
        cell: (session) => (
          <span className="whitespace-nowrap text-fg-2 tabular-nums">
            {formatDayTime(session.created_at)}
          </span>
        ),
      },
      {
        id: 'last_active',
        header: t('admin.sessions.column_last_active'),
        priority: true,
        cell: (session) => (
          <span className="whitespace-nowrap tabular-nums">
            {formatDayTime(session.last_seen_at)}
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <>
      {sessions.isPending ? (
        <LoadingRegion
          loading
          label={t('admin.common.loading')}
          skeleton={<Skeleton className="h-24 w-full" />}
        >
          {null}
        </LoadingRegion>
      ) : sessions.isError ? (
        <ErrorState
          title={t('admin.sessions.load_failed')}
          message={problemMessage(problemOf(sessions.error))}
          requestId={problemOf(sessions.error).requestId}
          onRetry={() => void sessions.refetch()}
          labels={errorStateLabels()}
        />
      ) : (
        <DataTable
          caption={t('admin.security.sessions_caption')}
          columns={columns}
          rows={live}
          getRowId={(session) => session.id}
          getRowLabel={sessionLabel}
          rowActions={(session) =>
            session.is_current ? (
              <StatusBadge form="solid">{t('admin.sessions.this_session')}</StatusBadge>
            ) : (
              <Button
                variant="secondary"
                size="compact"
                aria-label={t('admin.sessions.end_label', { session: sessionLabel(session) })}
                data-testid="security.sessions.end"
                onClick={() => setEnding(session)}
              >
                {t('admin.sessions.end')}
              </Button>
            )
          }
          labels={dataTableLabels<OwnSession>(live.length)}
          data-testid="security.sessions.table"
        />
      )}
      {sessions.isSuccess && live.every((session) => session.is_current) ? (
        <p className="text-body-sm text-fg-2" data-testid="security.sessions.only-this">
          {t('admin.sessions.only_this')}
        </p>
      ) : sessions.isSuccess ? (
        <div>
          <SignOutOthers />
        </div>
      ) : null}
      {idleMinutes ? (
        <p className="text-caption text-fg-2">
          {t('admin.sessions.footnote', { minutes: idleMinutes })}
        </p>
      ) : null}

      <ConfirmDialog
        open={ending !== undefined}
        onOpenChange={(open) => {
          if (!open && !end.isPending) setEnding(undefined);
        }}
        title={t('admin.sessions.end_own_title', { device: ending ? deviceText(ending) : '' })}
        description={t('admin.sessions.end_own_body')}
        destructive
        labels={{ confirm: t('admin.sessions.end_confirm'), cancel: t('admin.common.cancel') }}
        busy={end.isPending}
        onConfirm={() => {
          if (ending) end.mutate(ending.id);
        }}
      />
    </>
  );
};
