import {
  Button,
  DataTable,
  DateRangeFilter,
  EmptyState,
  Field,
  FilterBar,
  Notice,
  Select,
  StatusBadge,
  TextInput,
  resolveDateRange,
  type DataTableColumn,
  type DateRangeValue,
  type FilterChip,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { AUDIT_PAGE_SIZE, auditListQuery } from '../access/audit-queries';
import { onAuditAppended } from '../access/audit-events';
import { ExportButton, MyExports } from '../access/audit-export';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import {
  ACTOR_KINDS,
  AUDIT_PRESETS,
  TEXT_FILTERS,
  actorText,
  auditQuery,
  auditSearch,
  auditTime,
  cleanFilters,
  isSuperAdmin,
  rangeRefusal,
  searchFilters,
  type AuditEntry,
  type AuditSearch,
  type TextFilter,
} from '../lib/audit';
import { actionLabel, reasonPreview, targetLabel } from '../lib/approvals';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels, dateRangeLabels, filterBarLabels } from '../lib/labels';
import { ApiError } from '../lib/problem';
import { shortId } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A07 `/access/audit` (MOD-01-ADM-05a), boards A07a and A07e. The range is required
// (default the last 24 hours); the API refuses more than `admin.audit_query_max_days` and says
// how many days it allows (rule 39). Every filter is a URL parameter. Times are in the admin's
// own zone with UTC on hover (GAP-MOD01-49). Nothing here edits or deletes a row.

export const Route = createFileRoute('/access/audit/')({
  validateSearch: auditSearch,
  component: AuditLog,
});

/** The admin's own zone and its short name ("WAT"). */
const ownZone = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const label =
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((part) => part.type === 'timeZoneName')?.value ?? zone;
  return { zone, label };
};

const FILTER_LABEL: Record<TextFilter | 'admin_id' | 'actor_kind' | 'has_reason', MessageKey> = {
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
const ACTOR_LABEL = {
  admin: 'admin.audit.actor_kind_admin',
  system: 'admin.audit.actor_system',
  member: 'admin.audit.actor_member',
} as const;

/** The value a chip shows for a filter. */
const chipValue = (
  key: keyof typeof FILTER_LABEL,
  value: string,
  names: ReadonlyMap<string, string>,
) => {
  if (key === 'admin_id') return names.get(value) ?? shortId(value);
  if (key === 'actor_kind') return t(ACTOR_LABEL[value as keyof typeof ACTOR_LABEL]);
  if (key === 'has_reason') {
    return t(value === 'true' ? 'admin.audit.has_reason_yes' : 'admin.audit.has_reason_no');
  }
  return value;
};

function AuditLog() {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { names, admins, allowed: canListAdmins } = useAdminNames();
  const { me, holds } = useHolds();
  const canExport = holds('audit.export');
  // "Follow live" is for super admins only (GAP-MOD01-50); the event itself needs audit.read.
  const canFollow = isSuperAdmin(me);
  const [{ zone, label: zoneLabel }] = useState(ownZone);
  // "Last 24 hours" is counted from when the page (or the range) was chosen, so the query and
  // its pages stay one search; Refresh moves it on.
  const [at, setAt] = useState(() => new Date());
  const [cursor, setCursor] = usePageCursor(search);
  const range: DateRangeValue =
    search.range === 'custom' && search.from && search.to
      ? { preset: 'custom', from: search.from, to: search.to }
      : search.range && search.range !== 'custom'
        ? { preset: search.range }
        : { preset: '24h' };
  // A custom range is only sent once both days are picked.
  const [pendingCustom, setPendingCustom] = useState<DateRangeValue>();
  const shownRange = pendingCustom ?? range;
  const filters = searchFilters(search);
  const params = auditQuery(resolveDateRange(range, at, zone), filters, search.order === 'asc');
  const query = useQuery({
    ...auditListQuery({ ...params, ...(cursor ? { cursor } : {}) }),
    placeholderData: keepPreviousData,
  });

  const update = (next: AuditSearch) => {
    setCursor(undefined);
    void navigate({ search: next, replace: true });
  };
  const withRange = (value: DateRangeValue) => {
    if (value.preset === 'custom') {
      if (value.from === '' || value.to === '') {
        setPendingCustom(value);
        return;
      }
      setPendingCustom(undefined);
      setAt(new Date());
      update({ ...search, range: 'custom', from: value.from, to: value.to });
      return;
    }
    setPendingCustom(undefined);
    setAt(new Date());
    const { from: _from, to: _to, range: _range, ...rest } = search;
    const preset = AUDIT_PRESETS.find((item) => item === value.preset);
    update(preset && preset !== '24h' ? { ...rest, range: preset } : rest);
  };

  const chipKeys = Object.keys(FILTER_LABEL) as (keyof typeof FILTER_LABEL)[];
  const chips: FilterChip[] = chipKeys.flatMap((key) => {
    const value = search[key];
    if (!value) return [];
    const label = `${t(FILTER_LABEL[key])}: ${chipValue(key, value, names)}`;
    return [{ id: key, label, removeLabel: t('admin.audit.remove_filter', { filter: label }) }];
  });

  // Following live: each new row moves the period's end to now and reads the first page again,
  // so a row that matches the filters appears at the top. A custom period has a fixed end.
  const [live, setLive] = useState(false);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const following = live && canFollow && range.preset !== 'custom';
  useEffect(() => {
    if (!following) return;
    return onAuditAppended((row) => {
      setFresh((current) => new Set(current).add(row.id));
      setCursor(undefined);
      setAt(new Date());
    });
  }, [following, setCursor]);

  const refusal = query.error instanceof ApiError ? rangeRefusal(query.error.problem) : undefined;
  const rows = query.data?.items ?? [];
  const freshShown = following ? rows.filter((entry) => fresh.has(entry.id)).length : 0;
  const page = query.data;

  const columns: DataTableColumn<AuditEntry>[] = [
    {
      id: 'time',
      header: t('admin.audit.column_time', { zone: zoneLabel }),
      priority: true,
      cell: (entry) => {
        const time = auditTime(entry.created_at, zone);
        return (
          <time
            dateTime={entry.created_at}
            title={time.utc}
            className="whitespace-nowrap tabular-nums"
          >
            {time.local}
            <span className="sr-only"> ({time.utc})</span>
            {following && fresh.has(entry.id) ? (
              <span className="ml-2">
                <StatusBadge tone="info">{t('admin.audit.live_new')}</StatusBadge>
              </span>
            ) : null}
          </time>
        );
      },
    },
    {
      id: 'actor',
      header: t('admin.audit.column_actor'),
      cell: (entry) => actorText(entry),
    },
    {
      id: 'action',
      header: t('admin.audit.column_action'),
      priority: true,
      cell: (entry) => (
        <span>
          {actionLabel(entry.action) === entry.action ? (
            <span className="font-mono text-caption font-bold">{entry.action}</span>
          ) : (
            <>
              <span className="font-bold">{actionLabel(entry.action)}</span>
              <span className="block font-mono text-caption text-fg-2">{entry.action}</span>
            </>
          )}
        </span>
      ),
    },
    {
      id: 'target',
      header: t('admin.audit.column_target'),
      cell: (entry) => (
        <span>
          {targetLabel(entry.target_type)}
          {entry.target_id ? (
            <span className="block font-mono text-caption text-fg-2">
              {shortId(entry.target_id)}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'reason',
      header: t('admin.audit.column_reason'),
      cell: (entry) => (
        <span className="text-fg-2">{entry.reason ? reasonPreview(entry.reason) : '—'}</span>
      ),
    },
    {
      id: 'permission',
      header: t('admin.audit.column_permission'),
      cell: (entry) => (
        <span className="font-mono text-caption">{entry.permission_key ?? '—'}</span>
      ),
    },
    {
      id: 'approval',
      header: t('admin.audit.column_approval'),
      cell: (entry) =>
        entry.approval_id ? (
          <Link
            to="/access/approvals/$approvalId"
            params={{ approvalId: entry.approval_id }}
            className="font-mono text-caption underline"
            aria-label={t('admin.audit.approval_link', { id: shortId(entry.approval_id) })}
          >
            {shortId(entry.approval_id)}
          </Link>
        ) : (
          '—'
        ),
    },
    {
      id: 'ip',
      header: t('admin.audit.column_ip'),
      cell: (entry) => <span className="font-mono text-caption">{entry.ip ?? '—'}</span>,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.audit.title')}
        description={t('admin.audit.description')}
        crumbs={accessCrumbs({ label: t('admin.audit.title') })}
        actions={
          <>
            <Button asChild variant="secondary" size="compact">
              <Link to="/access/audit/chain" data-testid="audit.chain-link">
                {t('admin.audit.chain_link')}
              </Link>
            </Button>
            {canExport ? <ExportButton filters={filters} timeZone={zone} /> : null}
          </>
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-x-6 gap-y-3">
        <DateRangeFilter
          label={t('admin.audit.range')}
          value={shownRange}
          onChange={withRange}
          presets={AUDIT_PRESETS}
          timeZone={zone}
          timeZoneLabel={zoneLabel}
          labels={dateRangeLabels()}
          className="w-64"
        />
        <Field label={t('admin.audit.order')}>
          {(control) => (
            <Select
              {...control}
              value={search.order ?? 'desc'}
              frameClassName="w-48"
              data-testid="audit.order"
              onChange={(event) => {
                const { order: _order, ...rest } = search;
                update(event.target.value === 'asc' ? { ...rest, order: 'asc' } : rest);
              }}
            >
              <option value="desc">{t('admin.audit.order_newest')}</option>
              <option value="asc">{t('admin.audit.order_oldest')}</option>
            </Select>
          )}
        </Field>
        <Button
          variant="ghost"
          size="compact"
          data-testid="audit.refresh"
          onClick={() => {
            setCursor(undefined);
            setAt(new Date());
          }}
        >
          {t('admin.audit.refresh')}
        </Button>
        {canFollow ? (
          <Button
            variant={live ? 'primary' : 'secondary'}
            size="compact"
            aria-pressed={live}
            data-testid="audit.live"
            onClick={() => {
              setFresh(new Set());
              setLive((current) => !current);
            }}
          >
            {t('admin.audit.live')}
          </Button>
        ) : null}
      </div>
      {live && canFollow ? (
        <div className="mb-4" data-testid="audit.live-note" role="status">
          {following ? (
            <Notice tone="info" title={t('admin.audit.live_on')}>
              {freshShown > 0 ? t('admin.audit.live_count', { count: freshShown }) : null}
            </Notice>
          ) : (
            <Notice tone="warning" title={t('admin.audit.live_custom')} />
          )}
        </div>
      ) : null}
      {canExport ? <MyExports timeZone={zone} /> : null}
      <FilterBar
        className="mb-4"
        label={t('admin.audit.filters_label')}
        search={{
          value: search.q ?? '',
          onChange: (value) => {
            const { q: _q, ...rest } = search;
            update(value ? { ...rest, q: value } : rest);
          },
          label: t('admin.audit.search_label'),
          placeholder: t('admin.audit.search_placeholder'),
          isExactIdentifier: () => true,
        }}
        chips={chips}
        onRemoveChip={(id) => {
          const next = { ...search };
          delete next[id as keyof typeof FILTER_LABEL];
          update(next);
        }}
        onClearAll={() => {
          const { range: r, from, to, order } = search;
          update({
            ...(r ? { range: r } : {}),
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
            ...(order ? { order } : {}),
          });
        }}
        moreFilters={{
          title: t('admin.audit.more_filters'),
          content: (
            <AuditFilterForm
              search={search}
              admins={canListAdmins ? admins : []}
              onApply={(next) => update({ ...search, ...next })}
            />
          ),
        }}
        labels={filterBarLabels()}
      />
      {refusal ? (
        <div data-testid="audit.range-refused">
          <Notice live tone="warning" title={refusal}>
            {t('admin.audit.range_refused_body')}
          </Notice>
        </div>
      ) : query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.audit.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="audit.empty">
          <EmptyState title={t('admin.audit.empty')} body={t('admin.audit.empty_hint')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.audit.caption')}
          columns={columns}
          rows={rows}
          getRowId={(entry) => `${entry.created_at}/${entry.id}`}
          getRowLabel={(entry) =>
            `${actionLabel(entry.action)} · ${auditTime(entry.created_at, zone).local}`
          }
          rowActions={(entry) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/access/audit/$createdAt/$id"
                params={{ createdAt: entry.created_at, id: entry.id }}
                aria-label={t('admin.audit.view_label', { action: actionLabel(entry.action) })}
                data-testid="audit.view"
              >
                {t('admin.audit.view')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AuditEntry>(AUDIT_PAGE_SIZE)}
          data-testid="audit.table"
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
    </>
  );
}

/** The filters beyond the range, typed in one go and applied together. */
function AuditFilterForm({
  search,
  admins,
  onApply,
}: {
  search: AuditSearch;
  admins: readonly { id: string; display_name: string }[];
  onApply: (next: AuditSearch) => void;
}) {
  const [draft, setDraft] = useState<AuditSearch>(() => searchFilters(search));
  const [errors, setErrors] = useState<Partial<Record<TextFilter, MessageKey>>>({});
  const set = (key: keyof AuditSearch, value: string) =>
    setDraft((current) => ({ ...current, [key]: value === '' ? undefined : value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = cleanFilters(draft);
    setErrors(cleaned.errors);
    if (Object.keys(cleaned.errors).length > 0) return;
    const cleared = Object.fromEntries(
      [...TEXT_FILTERS, 'admin_id', 'actor_kind', 'has_reason'].map((key) => [key, undefined]),
    );
    onApply({ ...cleared, ...cleaned.filters });
  };
  return (
    <form noValidate onSubmit={submit} className="grid gap-4" data-testid="audit.filters">
      {admins.length > 0 ? (
        <Field label={t(FILTER_LABEL.admin_id)}>
          {(control) => (
            <Select
              {...control}
              value={draft.admin_id ?? ''}
              onChange={(event) => set('admin_id', event.target.value)}
            >
              <option value="">{t('admin.audit.anyone')}</option>
              {admins.map((admin) => (
                <option key={admin.id} value={admin.id}>
                  {admin.display_name}
                </option>
              ))}
            </Select>
          )}
        </Field>
      ) : null}
      <Field label={t(FILTER_LABEL.actor_kind)}>
        {(control) => (
          <Select
            {...control}
            value={draft.actor_kind ?? ''}
            onChange={(event) => set('actor_kind', event.target.value)}
          >
            <option value="">{t('admin.audit.anyone')}</option>
            {ACTOR_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(ACTOR_LABEL[kind])}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {TEXT_FILTERS.filter((key) => key !== 'q').map((key) => (
        <Field
          key={key}
          label={t(FILTER_LABEL[key])}
          {...(key === 'action' ? { hint: t('admin.audit.action_hint') } : {})}
          {...(errors[key] ? { error: t(errors[key]) } : {})}
        >
          {(control) => (
            <TextInput
              {...control}
              value={draft[key] ?? ''}
              spellCheck={false}
              onChange={(event) => set(key, event.target.value)}
              data-testid={`audit.filter.${key}`}
            />
          )}
        </Field>
      ))}
      <Field label={t(FILTER_LABEL.has_reason)}>
        {(control) => (
          <Select
            {...control}
            value={draft.has_reason ?? ''}
            onChange={(event) => set('has_reason', event.target.value)}
          >
            <option value="">{t('admin.audit.has_reason_any')}</option>
            <option value="true">{t('admin.audit.has_reason_yes')}</option>
            <option value="false">{t('admin.audit.has_reason_no')}</option>
          </Select>
        )}
      </Field>
      <div>
        <Button type="submit" data-testid="audit.filters-apply">
          {t('admin.audit.apply_filters')}
        </Button>
      </div>
    </form>
  );
}
