import {
  Button,
  Field,
  JsonDiff,
  Notice,
  SegmentedControl,
  StatusBadge,
  TextArea,
  Timeline,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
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
import { diffLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import {
  diffRows,
  parseValue,
  valueErrors,
  valueHint,
  valueText,
  valueWithUnit,
  type ValueField,
} from '../lib/remote-config';
import {
  isStepUpCancelled,
  remoteKeyQuery,
  useRemoteHistory,
  useRemoteRequests,
  useRemoteWrite,
  type RemoteRead,
} from './config-queries';
import { FlagPendingNotices } from './flag-ui';

// One remote-config key's panel (A31 `/platform/remote-config`, MOD-02-ADM-01b; shared with A24
// `/engagement/tuning`, P-0892): the key read with its version, its editor (the value only,
// GAP-MOD02-21, checked against its type and range, sent as a request a second admin approves
// under the key's own permission, rule 6) and its history from the audit log (GAP-MOD02-54).
// Moved here unchanged from A31's route; the page Cancel returns to is the only new input.

export type CancelTo = '/platform/remote-config' | '/engagement/tuning';

/** The chosen key, read with its version, then its editor and history. */
export function KeyPanel({
  remoteKey,
  cancelTo,
}: {
  remoteKey: string;
  /** The page Cancel returns to, without a key chosen. */
  cancelTo: CancelTo;
}) {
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
        <ValueEditor key={query.data.row.key} read={query.data} cancelTo={cancelTo} />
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
function ValueEditor({ read, cancelTo }: { read: RemoteRead; cancelTo: CancelTo }) {
  // P-1016 (A9): the value is edited against the read it started from and sent with its `ETag`.
  // When the key changes meanwhile (a 412, or a newer read), what was typed is kept, Send is
  // blocked, and "Load the latest" starts again from the newer value, the reason kept.
  const [base, setBase] = useState(read);
  const [refused, setRefused] = useState(false);
  const stale = refused || read.etag !== base.etag;
  const { row, etag } = base;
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
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const errors = valueErrors(text, reason, row);
  const parsed = parseValue(text, row);
  const errorOf = (field: ValueField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };

  const loadLatest = () => {
    setBase(read);
    setText(valueText(read.row.value));
    setRefused(false);
  };

  const submit = () => {
    setTried(true);
    if (stale) return;
    if (errors.length > 0 || !parsed.ok) {
      focusInvalid();
      return;
    }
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
          if (problem.reason === 'precondition_failed') {
            setRefused(true);
            return;
          }
          toast.show({ tone: 'error', message: problemMessage(problem) });
        },
      },
    );
  };

  return (
    <div ref={summaryScope} className="flex flex-col gap-4">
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
      {stale ? (
        <div data-testid="remote.stale">
          <Notice
            tone="error"
            title={t('admin.remote.changed_title')}
            action={
              <Button variant="secondary" onClick={loadLatest} data-testid="remote.reload">
                {t('admin.catalogues.load_latest')}
              </Button>
            }
          >
            {t('admin.remote.changed_body')}
          </Notice>
        </div>
      ) : null}
      <FlagPendingNotices requests={pendingFor(row.key)} names={names} onlyMine={onlyMine} />
      <ErrorSummary
        focused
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
            onClick={() => void navigate({ to: cancelTo, search: {} })}
            data-testid="remote.cancel"
          >
            {t('admin.common.cancel')}
          </Button>
          <Button onClick={submit} disabled={write.isPending || stale} data-testid="remote.send">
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
