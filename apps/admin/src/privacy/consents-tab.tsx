import {
  CONSENT_RECORD_KINDS,
  type ConsentRecordKind,
  type CurrentConsentSchema,
} from '@1minitman/contracts';
import {
  Button,
  DataTable,
  EmptyState,
  Field,
  Select,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDay, formatDayTime } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { isUuid, type PrivacySearch } from '../lib/legal-holds';
import {
  consentsQueryOf,
  type ConsentAggregate,
  type ConsentHistoryItem,
} from '../lib/privacy-reads';
import { CONSENT_HISTORY_PAGE_SIZE, consentsQuery } from './privacy-read-queries';

// A36 Consents (P-1450, TRX-1225; [ADM A36]): members by their current consent per kind, version
// and action (`v_current_consents`, counts only), and one member's current state and history when
// an admin looks them up. The member id stays in the page, never in the URL (as on Legal holds);
// address and user agent come masked from the API. Consent state only, never a genotype or faith
// answer. The regulator export waits on the owner (GAP-MOD16-30) and is not here.

type CurrentConsent = z.infer<typeof CurrentConsentSchema>;

const Code = ({ value }: { value: string }) => <span className="font-mono">{value}</span>;
const actionLabel = (action: 'granted' | 'withdrawn') => t(`admin.privacy.action_${action}`);
const documentText = (document: CurrentConsent['document']) =>
  document ? `${document.kind} ${document.version} (${document.locale})` : '—';

const aggregateColumns: DataTableColumn<ConsentAggregate>[] = [
  {
    id: 'kind',
    header: t('admin.privacy.consents_column_kind'),
    priority: true,
    cell: (row) => <Code value={row.kind} />,
  },
  { id: 'version', header: t('admin.privacy.consents_column_version'), cell: (row) => row.version },
  {
    id: 'action',
    header: t('admin.privacy.consents_column_action'),
    cell: (row) => actionLabel(row.action),
  },
  {
    id: 'members',
    header: t('admin.privacy.consents_column_members'),
    priority: true,
    cell: (row) => (
      <span className="tabular-nums" data-testid="consents.members">
        {row.members}
      </span>
    ),
  },
];

const currentColumns: DataTableColumn<CurrentConsent>[] = [
  {
    id: 'kind',
    header: t('admin.privacy.consents_column_kind'),
    priority: true,
    cell: (row) => <Code value={row.kind} />,
  },
  {
    id: 'action',
    header: t('admin.privacy.consents_column_action'),
    priority: true,
    cell: (row) => actionLabel(row.action),
  },
  { id: 'version', header: t('admin.privacy.consents_column_version'), cell: (row) => row.version },
  {
    id: 'document',
    header: t('admin.privacy.consents_column_document'),
    cell: (row) => documentText(row.document),
  },
  {
    id: 'when',
    header: t('admin.privacy.consents_column_when'),
    cell: (row) => formatDayTime(row.created_at),
  },
  {
    id: 'erase_by',
    header: t('admin.privacy.consents_column_erase_by'),
    cell: (row) => (row.erase_by ? formatDay(row.erase_by) : <span className="text-fg-2">—</span>),
  },
];

const historyColumns: DataTableColumn<ConsentHistoryItem>[] = [
  {
    id: 'when',
    header: t('admin.privacy.consents_column_when'),
    priority: true,
    cell: (row) => formatDayTime(row.created_at),
  },
  {
    id: 'kind',
    header: t('admin.privacy.consents_column_kind'),
    priority: true,
    cell: (row) => <Code value={row.kind} />,
  },
  {
    id: 'action',
    header: t('admin.privacy.consents_column_action'),
    cell: (row) => actionLabel(row.action),
  },
  { id: 'version', header: t('admin.privacy.consents_column_version'), cell: (row) => row.version },
  {
    id: 'screen',
    header: t('admin.privacy.consents_column_screen'),
    cell: (row) => <Code value={row.screen_code} />,
  },
  {
    id: 'ip',
    header: t('admin.privacy.consents_column_ip'),
    cell: (row) => row.ip ?? <span className="text-fg-2">—</span>,
  },
  {
    id: 'user_agent',
    header: t('admin.privacy.consents_column_user_agent'),
    cell: (row) => <span className="break-all">{row.user_agent ?? '—'}</span>,
  },
];

export function ConsentsTab({
  search,
  onFilter,
}: {
  search: PrivacySearch;
  onFilter: (kind: ConsentRecordKind | undefined) => void;
}) {
  const [draft, setDraft] = useState('');
  const [memberId, setMemberId] = useState<string>();
  const [shown, setShown] = useState(false);
  const [cursors, setCursors] = useCursorStack({ kind: search.consent_kind, memberId });
  const cursor = cursors.at(-1);
  const query = useQuery(consentsQuery(consentsQueryOf(search, memberId, cursor)));
  const data = query.data;
  const member = data?.member ?? null;
  const memberError =
    shown && draft.trim() !== '' && !isUuid(draft)
      ? t('admin.privacy.consents_member_error')
      : undefined;

  const find = () => {
    setShown(true);
    const value = draft.trim();
    if (value === '') setMemberId(undefined);
    else if (isUuid(value)) setMemberId(value);
  };

  return (
    <section className="flex flex-col gap-4" aria-labelledby="consents-heading">
      <h2 id="consents-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.tab_consents')}
      </h2>
      <div className="flex flex-wrap items-end gap-3">
        <Field id="consents-kind" label={t('admin.privacy.consents_filter_kind')}>
          {(control) => (
            <Select
              {...control}
              value={search.consent_kind ?? ''}
              onChange={(event) =>
                onFilter((event.target.value || undefined) as ConsentRecordKind | undefined)
              }
              data-testid="consents.filter_kind"
            >
              <option value="">{t('admin.privacy.filter_any')}</option>
              {CONSENT_RECORD_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <form
          className="flex items-end gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            find();
          }}
        >
          <Field
            id="consents-member"
            label={t('admin.privacy.consents_member')}
            hint={t('admin.privacy.consents_member_hint')}
            {...(memberError ? { error: memberError } : {})}
          >
            {(control) => (
              <TextInput
                {...control}
                value={draft}
                maxLength={36}
                autoComplete="off"
                className="font-mono"
                onChange={(event) => setDraft(event.target.value)}
                data-testid="consents.member"
              />
            )}
          </Field>
          <Button type="submit" variant="secondary" size="compact" data-testid="consents.find">
            {t('admin.privacy.consents_find')}
          </Button>
        </form>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.privacy.consents_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          {data && data.aggregates.length > 0 ? (
            <DataTable
              caption={t('admin.privacy.consents_counts_caption')}
              columns={aggregateColumns}
              rows={data.aggregates}
              getRowId={(row) => `${row.kind}/${row.version}/${row.action}`}
              getRowLabel={(row) => `${row.kind} ${row.version}`}
              labels={dataTableLabels<ConsentAggregate>(data.aggregates.length)}
              data-testid="consents.counts"
            />
          ) : (
            <div data-testid="consents.empty">
              <EmptyState title={t('admin.privacy.consents_empty')} />
            </div>
          )}
          {member ? (
            <div className="flex flex-col gap-4" data-testid="consents.member_view">
              <h3 className="text-body font-bold">
                {t('admin.privacy.consents_member_title')}{' '}
                <Link
                  to="/members/$memberId"
                  params={{ memberId: member.user_id }}
                  className="font-mono underline"
                >
                  {member.user_id}
                </Link>
              </h3>
              {member.current.length === 0 ? (
                <EmptyState title={t('admin.privacy.consents_member_none')} />
              ) : (
                <DataTable
                  caption={t('admin.privacy.consents_current_caption')}
                  columns={currentColumns}
                  rows={member.current}
                  getRowId={(row) => row.kind}
                  getRowLabel={(row) => row.kind}
                  labels={dataTableLabels<CurrentConsent>(member.current.length)}
                  data-testid="consents.current"
                />
              )}
              {member.history.items.length > 0 ? (
                <DataTable
                  caption={t('admin.privacy.consents_history_caption')}
                  columns={historyColumns}
                  rows={member.history.items}
                  getRowId={(row) => row.id}
                  getRowLabel={(row) => `${row.kind} ${row.created_at}`}
                  labels={dataTableLabels<ConsentHistoryItem>(CONSENT_HISTORY_PAGE_SIZE)}
                  data-testid="consents.history"
                  {...(member.history.next_cursor || cursors.length > 0
                    ? {
                        pager: {
                          summary: '',
                          hasPrevious: cursors.length > 0,
                          hasNext: member.history.next_cursor !== null,
                          onPrevious: () => setCursors((list) => list.slice(0, -1)),
                          onNext: () => {
                            const next = member.history.next_cursor;
                            if (next) setCursors((list) => [...list, next]);
                          },
                        },
                      }
                    : {})}
                />
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
