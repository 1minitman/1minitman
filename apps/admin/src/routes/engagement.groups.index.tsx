import { GROUP_JOIN_RULES } from '@1minitman/contracts';
import {
  Button,
  DataTable,
  EmptyState,
  SegmentedControl,
  Select,
  StatusBadge,
  TextInput,
  TierBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useCityNames } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { GroupActionDialog } from '../engagement/group-action-dialog';
import { ACTION_LABEL, useGroupActions } from '../engagement/group-actions';
import { groupListQuery } from '../engagement/group-queries';
import {
  actionsFor,
  GROUP_TABS,
  groupSearch,
  groupTab,
  isGroupFiltered,
  ownerTier,
  renameShown,
  type AdminGroupRow,
  type GroupAction,
  type GroupSearch,
} from '../lib/groups';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A18 `/engagement/groups` (MOD-12-ADM-01, P-0887; MOD-12 plan §4.1; TRX-369;
// coordinator rulings of 23 Dec 2026): the groups the admin's scope reaches, by status, "Waiting
// for review" first and oldest first; filters (city for config.markets holders, join rule, has
// reports) and a name search in the URL. Each row's actions go through the reason dialog: approve,
// pause, resume, remove (with a tick), keep and dismiss its reports. "Ask the owner to rename"
// stays disabled until the owner's note copy exists (GAP-MOD12-51). No message content is shown
// (rule 22). Transfer and the detail are MOD-12-ADM-02's. Needs groups.moderate.

export const Route = createFileRoute('/engagement/groups/')({
  validateSearch: groupSearch,
  component: Groups,
});

const PAGE_SIZE = 50;

const STATUS_TONE: Record<string, 'warning' | 'success' | 'neutral' | 'error'> = {
  pending_review: 'warning',
  active: 'success',
  paused: 'neutral',
  removed: 'error',
  deleted: 'neutral',
};

function Groups() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const tab = groupTab(search);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({ ...groupListQuery(search, cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;
  const cities = useCityNames(true);
  const [name, setName] = useState(search.q ?? '');
  const [pending, setPending] = useState<{ action: GroupAction; item: AdminGroupRow } | null>(null);
  const { run, busy } = useGroupActions();

  const update = (next: GroupSearch) => {
    setCursors([]);
    void navigate({ search: groupSearch(next as Record<string, unknown>), replace: true });
  };
  const setFilter = (key: keyof GroupSearch, value: string | undefined) => {
    const next: Record<string, unknown> = { ...search };
    if (value === undefined || value === '') delete next[key];
    else next[key] = value;
    update(next as GroupSearch);
  };

  const columns: DataTableColumn<AdminGroupRow>[] = [
    {
      id: 'name',
      header: t('admin.groups.column_name'),
      priority: true,
      cell: (item) => (
        <span>
          <Link
            to="/engagement/groups/$groupId"
            params={{ groupId: item.id }}
            className="font-bold underline-offset-2 hover:underline"
            data-testid="groups.name"
          >
            {item.name}
          </Link>
          {item.description ? (
            <span className="block text-caption text-fg-2" data-testid="groups.description">
              {item.description}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'owner',
      header: t('admin.groups.column_owner'),
      cell: (item) => (
        <span className="inline-flex items-center gap-2" data-testid="groups.owner">
          {item.owner_nickname ?? t('admin.groups.no_nickname')}
          <TierBadge tier={ownerTier(item.owner_role)}>
            {t(`admin.members.role_${item.owner_role}` as MessageKey)}
          </TierBadge>
        </span>
      ),
    },
    {
      id: 'city',
      header: t('admin.groups.column_city'),
      cell: (item) => (
        <span data-testid="groups.city">{item.city_name ?? t('admin.groups.no_city')}</span>
      ),
    },
    {
      id: 'join',
      header: t('admin.groups.column_join_rule'),
      cell: (item) => t(`admin.groups.join_${item.join_rule}` as MessageKey),
    },
    {
      id: 'post',
      header: t('admin.groups.column_post_rule'),
      cell: (item) => t(`admin.groups.post_${item.post_rule}` as MessageKey),
    },
    {
      id: 'members',
      header: t('admin.groups.column_members'),
      cell: (item) => (
        <span className="font-mono" data-testid="groups.members">
          {item.member_count} / {item.max_members}
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.groups.column_status'),
      cell: (item) => (
        <span data-testid="groups.status">
          <StatusBadge tone={STATUS_TONE[item.status] ?? 'neutral'}>
            {t(`admin.groups.status_${item.status}` as MessageKey)}
          </StatusBadge>
        </span>
      ),
    },
    {
      id: 'created',
      header: t('admin.groups.column_created'),
      cell: (item) => formatDayTime(item.created_at),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.groups.title')}
        description={t('admin.groups.description')}
        crumbs={breadcrumbsFor('/engagement/groups')}
      />
      <div className="mb-3">
        <SegmentedControl
          label={t('admin.groups.tabs')}
          value={tab}
          onChange={(value) => setFilter('status', value === 'pending_review' ? undefined : value)}
          options={GROUP_TABS.map((value) => ({
            value,
            label: t(`admin.groups.tab_${value}` as MessageKey),
          }))}
          data-testid="groups.tabs"
        />
      </div>
      <form
        className="mb-3 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setFilter('q', name.trim());
        }}
      >
        <label className="inline-flex flex-col gap-1 text-body-sm font-bold">
          {t('admin.groups.find')}
          <TextInput
            value={name}
            maxLength={40}
            frameClassName="w-64"
            onChange={(event) => setName(event.target.value)}
            data-testid="groups.find"
          />
        </label>
        <Button type="submit" variant="secondary" data-testid="groups.find_go">
          {t('admin.groups.find_go')}
        </Button>
      </form>
      <div className="mb-4 flex flex-wrap items-end gap-4">
        {cities.allowed ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.groups.column_city')}
            <Select
              value={search.city_id === undefined ? '' : String(search.city_id)}
              frameClassName="w-48"
              data-testid="groups.city_filter"
              onChange={(event) => setFilter('city_id', event.target.value)}
            >
              <option value="">{t('admin.cases.any')}</option>
              {cities.cities.map((city) => (
                <option key={city.id} value={String(city.id)}>
                  {city.name}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.groups.column_join_rule')}
          <Select
            value={search.join_rule ?? ''}
            frameClassName="w-40"
            data-testid="groups.join_filter"
            onChange={(event) => setFilter('join_rule', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {GROUP_JOIN_RULES.map((value) => (
              <option key={value} value={value}>
                {t(`admin.groups.join_${value}` as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          <input
            type="checkbox"
            checked={search.has_reports === true}
            onChange={(event) => setFilter('has_reports', event.target.checked ? 'true' : '')}
            data-testid="groups.reports_filter"
          />
          {t('admin.groups.has_reports')}
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.groups.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="groups.empty">
          <EmptyState
            title={t(
              isGroupFiltered(search)
                ? 'admin.groups.empty_filtered'
                : (`admin.groups.empty_${tab}` as MessageKey),
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.groups.caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.name}
          rowActions={(item) => (
            <span className="inline-flex flex-wrap gap-1">
              {actionsFor(item, search.has_reports === true).map((action) => (
                <Button
                  key={action}
                  variant={action === 'remove' ? 'destructive-outline' : 'secondary'}
                  size="compact"
                  onClick={() => setPending({ action, item })}
                  data-testid={`groups.action.${action}`}
                >
                  {t(ACTION_LABEL[action])}
                </Button>
              ))}
              {renameShown(item) ? (
                <Button
                  variant="ghost"
                  size="compact"
                  disabled
                  title={t('admin.groups.rename_unavailable')}
                  aria-describedby="groups-rename-unavailable"
                  data-testid="groups.action.rename"
                >
                  {t('admin.groups.rename')}
                </Button>
              ) : null}
            </span>
          )}
          labels={dataTableLabels<AdminGroupRow>(PAGE_SIZE)}
          data-testid="groups.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
      <p
        id="groups-rename-unavailable"
        className="mt-3 text-caption text-fg-2"
        data-testid="groups.rename_note"
      >
        {t('admin.groups.rename_unavailable')}
      </p>
      {pending ? (
        <GroupActionDialog
          action={pending.action}
          item={pending.item}
          busy={busy}
          onClose={() => setPending(null)}
          onConfirm={(reason) => {
            void run(pending.action, pending.item, reason).then((outcome) => {
              if (outcome !== 'cancelled') setPending(null);
            });
          }}
        />
      ) : null}
    </>
  );
}
