import {
  Button,
  DataTable,
  EmptyState,
  Field,
  JsonDiff,
  Notice,
  SegmentedControl,
  StatusBadge,
  TextArea,
  Timeline,
  useToast,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  useSent,
} from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { actionLabel } from '../lib/approvals';
import { actorText } from '../lib/audit';
import { t } from '../lib/i18n';
import { dataTableLabels, diffLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import {
  diffRows,
  parseValue,
  valueErrors,
  valueHint,
  valueText,
  valueWithUnit,
  type RemoteKey,
  type ValueField,
} from '../lib/remote-config';
import {
  isStepUpCancelled,
  remoteKeyQuery,
  remoteKeysQuery,
  useRemoteHistory,
  useRemoteRequests,
  useRemoteWrite,
  type RemoteRead,
} from '../platform/config-queries';
import { FlagPendingNotices, PendingBadge, platformCrumbs } from '../platform/flag-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';
import { useValidSearch } from '../lib/route-search';

// Admin spec A31 `/platform/remote-config` (MOD-02-ADM-01b), board A31c: every key the apps and
// the server read, with its raw value, and beside it the editor for the key chosen (`?key=`).
// A change is the value only (GAP-MOD02-21), checked against the key's type and range before it
// is sent, and is a request a second admin approves under the key's own permission (rule 6).
// Requests waiting show as notices and a row badge (GAP-MOD02-48 rule); the history comes from
// the audit log for `audit.read` holders only (GAP-MOD02-54). Editing needs 1024 px (Q17).

interface RemoteSearch {
  key?: string;
}

export const Route = createFileRoute('/platform/remote-config')({
  validateSearch: (raw: Record<string, unknown>): RemoteSearch =>
    typeof raw.key === 'string' && raw.key.length > 0 && raw.key.length <= 100
      ? { key: raw.key }
      : {},
  component: RemoteConfig,
});

function RemoteConfig() {
  const { key } = useValidSearch(Route);
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(remoteKeysQuery(cursor));
  const header = (
    <PageHeader
      title={t('admin.remote.title')}
      description={t('admin.remote.description')}
      crumbs={platformCrumbs({ label: t('admin.remote.title') })}
    />
  );
  const editing = wide && holds('config.remote') && key !== undefined;

  return (
    <>
      {header}
      <RemotePending />
      {query.isError ? (
        <LoadFailed
          title={t('admin.remote.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <div className={editing ? 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6' : ''}>
          <KeyTable
            rows={query.data.items}
            chosen={key}
            canEdit={wide && holds('config.remote')}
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
          {editing ? <KeyPanel key={key} remoteKey={key} /> : null}
        </div>
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.remote.larger_screen')} /> : null}
    </>
  );
}

/** Every remote-config request still waiting, above the list. */
function RemotePending() {
  const { requests, onlyMine } = useRemoteRequests();
  const { names } = useAdminNames();
  return <FlagPendingNotices requests={requests} names={names} onlyMine={onlyMine} />;
}

function KeyTable({
  rows,
  chosen,
  canEdit,
  pager,
}: {
  rows: RemoteKey[];
  chosen: string | undefined;
  canEdit: boolean;
  pager: Parameters<typeof DataTable<RemoteKey>>[0]['pager'];
}) {
  const { pendingFor } = useRemoteRequests();
  const columns: DataTableColumn<RemoteKey>[] = [
    {
      id: 'key',
      header: t('admin.remote.column_key'),
      priority: true,
      cell: (row) =>
        canEdit ? (
          <Link
            to="/platform/remote-config"
            search={{ key: row.key }}
            aria-current={row.key === chosen ? 'true' : undefined}
            className="font-mono font-bold break-all underline"
            data-testid="remote.open"
          >
            {row.key}
          </Link>
        ) : (
          <span className="font-mono font-bold break-all">{row.key}</span>
        ),
    },
    {
      id: 'value',
      header: t('admin.remote.column_value'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1">
          <span className="font-mono break-all">{valueWithUnit(row)}</span>
          {pendingFor(row.key).length > 0 ? <PendingBadge /> : null}
        </span>
      ),
    },
    {
      id: 'public',
      header: t('admin.remote.column_public'),
      cell: (row) => t(row.is_public ? 'admin.remote.public_yes' : 'admin.remote.public_no'),
    },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.remote.empty')} />;
  return (
    <DataTable
      caption={t('admin.remote.caption', { shown: rows.length })}
      columns={columns}
      rows={rows}
      getRowId={(row) => row.key}
      getRowLabel={(row) => row.key}
      labels={dataTableLabels<RemoteKey>(rows.length)}
      data-testid="remote.table"
      {...(pager ? { pager } : {})}
    />
  );
}

/** The chosen key, read with its version, then its editor and history. */
function KeyPanel({ remoteKey }: { remoteKey: string }) {
  const { holds } = useHolds();
  const query = useQuery(remoteKeyQuery(remoteKey));
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return problemOf(query.error).reason === 'not_found' ? (
      <Notice tone="error" title={t('admin.remote.not_found')} />
    ) : (
      <LoadFailed
        title={t('admin.remote.key_load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <section
      className="flex flex-col gap-6"
      aria-labelledby="remote-key"
      data-testid="remote.editor"
    >
      {holds(query.data.row.permission_key) ? (
        <ValueEditor key={query.data.etag} read={query.data} />
      ) : (
        // The key is changed under its own permission (rule 6), which this admin lacks.
        <>
          <h2 id="remote-key" className="font-mono text-heading-sm font-bold break-all">
            {remoteKey}
          </h2>
          <p className="font-mono">{valueWithUnit(query.data.row)}</p>
          <Notice
            title={t('admin.remote.other_permission', {
              permission: query.data.row.permission_key,
            })}
          />
        </>
      )}
      <History remoteKey={remoteKey} />
    </section>
  );
}

type View = 'editor' | 'diff';

const FIELD_ID: Record<ValueField, string> = { value: 'remote-value', reason: 'remote-reason' };

/** "Remote config"'s right side: the value box, "Compare versions", the reason and send. */
function ValueEditor({ read }: { read: RemoteRead }) {
  const { row, etag } = read;
  const write = useRemoteWrite();
  const toast = useToast();
  const navigate = useNavigate();
  const { sent, add } = useSent();
  const { names } = useAdminNames();
  const { pendingFor, onlyMine } = useRemoteRequests();
  const [text, setText] = useState(() => valueText(row.value));
  const [reason, setReason] = useState('');
  const [view, setView] = useState<View>('editor');
  const [tried, setTried] = useState(false);
  const errors = valueErrors(text, reason, row);
  const parsed = parseValue(text, row);
  const errorOf = (field: ValueField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };

  const submit = () => {
    setTried(true);
    if (errors.length > 0 || !parsed.ok) return;
    write.mutate(
      { key: row.key, etag, value: parsed.value, reason },
      {
        onSuccess: (request) => {
          add([request]);
          setTried(false);
          setReason('');
        },
        onError: (failure) => {
          if (isStepUpCancelled(failure)) return;
          const problem = problemOf(failure);
          toast.show({
            tone: 'error',
            message:
              problem.reason === 'precondition_failed'
                ? t('admin.remote.refused_changed')
                : problemMessage(problem),
          });
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="remote-key" className="font-mono text-heading-sm font-bold break-all">
          {row.key}
        </h2>
        <span className="flex flex-wrap gap-1">
          <StatusBadge form="soft">{row.value_type}</StatusBadge>
          {row.is_public ? (
            <StatusBadge form="outline">{t('admin.remote.read_by_apps')}</StatusBadge>
          ) : null}
        </span>
        <p className="text-fg-2">{row.description}</p>
      </div>
      <SentNotices sent={sent} />
      <FlagPendingNotices requests={pendingFor(row.key)} names={names} onlyMine={onlyMine} />
      <ErrorSummary
        errors={
          tried
            ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
            : []
        }
      />
      <SegmentedControl
        label={t('admin.remote.view_label')}
        options={[
          { value: 'editor', label: t('admin.remote.view_editor') },
          { value: 'diff', label: t('admin.remote.view_diff') },
        ]}
        value={view}
        onChange={setView}
        data-testid="remote.view"
      />
      {view === 'editor' ? (
        <Field
          id={FIELD_ID.value}
          label={t('admin.remote.field_value')}
          requirement={t('admin.common.required')}
          required
          hint={`${valueHint(row)} ${t('admin.remote.version_live', { version: row.version })}`}
          error={errorOf('value')}
        >
          {(control) => (
            <TextArea
              {...control}
              className="font-mono"
              rows={row.value_type === 'json' ? 8 : 2}
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.target.value)}
              data-testid="remote.value"
            />
          )}
        </Field>
      ) : parsed.ok ? (
        <JsonDiff
          caption={t('admin.remote.diff_caption', { version: row.version })}
          rows={diffRows(row.key, row.value, parsed.value)}
          labels={diffLabels()}
        />
      ) : (
        <Notice tone="warning" title={t('admin.remote.diff_unreadable')} />
      )}
      <ReasonField
        id={FIELD_ID.reason}
        value={reason}
        onChange={setReason}
        error={errorOf('reason')}
      />
      <div className="flex flex-col gap-2">
        <span className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => void navigate({ to: '/platform/remote-config', search: {} })}
            data-testid="remote.cancel"
          >
            {t('admin.common.cancel')}
          </Button>
          <Button onClick={submit} disabled={write.isPending} data-testid="remote.send">
            {t('admin.remote.send')}
          </Button>
        </span>
        <p className="text-fg-2" data-testid="remote.send-why">
          {tried && errors.length > 0 ? t('admin.remote.send_fix') : t('admin.remote.send_why')}
        </p>
      </div>
    </div>
  );
}

/** The key's changes from the audit log, for `audit.read` only (GAP-MOD02-54). */
function History({ remoteKey }: { remoteKey: string }) {
  const { allowed, query } = useRemoteHistory(remoteKey);
  if (!allowed) return null;
  const items = query.data?.items ?? [];
  return (
    <section className="flex flex-col gap-2" data-testid="remote.history">
      <h2 className="font-bold">{t('admin.remote.history_title')}</h2>
      {query.isError ? (
        <p className="text-fg-2">{t('admin.remote.history_failed')}</p>
      ) : items.length === 0 ? (
        <p className="text-fg-2">{query.isPending ? '' : t('admin.remote.history_empty')}</p>
      ) : (
        <Timeline
          label={t('admin.remote.history_title')}
          events={items.map((entry) => ({
            id: entry.id,
            title: (
              <Link
                to="/access/audit/$createdAt/$id"
                params={{ createdAt: entry.created_at, id: entry.id }}
                className="underline"
              >
                {actionLabel(entry.action)}
              </Link>
            ),
            actor: actorText(entry),
            time: formatDayTime(entry.created_at),
            dateTime: entry.created_at,
          }))}
        />
      )}
    </section>
  );
}
