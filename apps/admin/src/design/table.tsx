import {
  Button,
  DataTable,
  DateRangeFilter,
  DetailDrawer,
  EmptyState,
  ErrorState,
  FilterBar,
  KeyValueList,
  LoadingRegion,
  Skeleton,
  StatusBadge,
  TierBadge,
  type DataTableColumn,
  type DataTableSort,
  type DateRangeValue,
} from '@1minitman/ui-web';
import { useMemo, useState } from 'react';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels, dateRangeLabels, errorStateLabels, filterBarLabels } from '../lib/labels';
import { SAMPLE_MEMBERS, SAMPLE_REQUEST_ID, type SampleMember } from './fixtures';
import { GallerySection, Specimen } from './section';
import { useDisplayZone } from '../lib/display-zone';

const PLAN: Record<SampleMember['tier'], MessageKey> = {
  basic: 'admin.design.plan_free',
  'black-badge': 'admin.design.plan_black_badge',
  premium: 'admin.design.plan_premium',
  gold: 'admin.design.plan_gold',
};
const STATUS = {
  active: ['success', 'admin.design.status_active'],
  pending: ['warning', 'admin.design.status_pending'],
  banned: ['error', 'admin.design.status_banned'],
} as const;
const VIEWS = [
  ['table', 'admin.design.show_table'],
  ['loading', 'admin.design.show_loading'],
  ['empty', 'admin.design.show_empty'],
  ['error', 'admin.design.show_error'],
] as const;
type View = (typeof VIEWS)[number][0];

const INITIAL_CHIPS = ['admin.design.chip_country', 'admin.design.chip_plan'] as const;
const rowLabel = (member: SampleMember) => `${member.name} (…${member.id})`;

export const TableSection = () => {
  const zone = useDisplayZone();
  const [view, setView] = useState<View>('table');
  const [search, setSearch] = useState('');
  const [chips, setChips] = useState<readonly MessageKey[]>(INITIAL_CHIPS);
  const [range, setRange] = useState<DateRangeValue>({ preset: '30d' });
  const [sort, setSort] = useState<DataTableSort>({ columnId: 'joined', direction: 'desc' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [opened, setOpened] = useState<SampleMember>();

  const columns = useMemo<DataTableColumn<SampleMember>[]>(
    () => [
      {
        id: 'name',
        header: t('admin.design.col_member'),
        cell: (row) => <span className="font-semibold">{row.name}</span>,
        hideable: false,
        priority: true,
      },
      { id: 'city', header: t('admin.design.col_city'), cell: (row) => row.city },
      {
        id: 'plan',
        header: t('admin.design.col_plan'),
        cell: (row) => <TierBadge tier={row.tier}>{t(PLAN[row.tier])}</TierBadge>,
        priority: true,
      },
      {
        id: 'status',
        header: t('admin.design.col_status'),
        cell: (row) => (
          <StatusBadge tone={STATUS[row.status][0]}>{t(STATUS[row.status][1])}</StatusBadge>
        ),
        priority: true,
      },
      {
        id: 'reports',
        header: t('admin.design.col_reports'),
        cell: (row) => row.reports,
        sortable: true,
        numeric: true,
      },
      {
        id: 'joined',
        header: t('admin.design.col_joined'),
        cell: (row) => row.joined,
        sortable: true,
      },
    ],
    [],
  );

  // The gallery has no API, so it filters and sorts its five sample rows here.
  const rows = useMemo(() => {
    const needle = search.toLowerCase();
    const found = SAMPLE_MEMBERS.filter((member) =>
      `${member.name} ${member.id}`.toLowerCase().includes(needle),
    );
    const direction = sort.direction === 'asc' ? 1 : -1;
    return [...found].sort((a, b) =>
      sort.columnId === 'reports'
        ? (a.reports - b.reports) * direction
        : (SAMPLE_MEMBERS.indexOf(a) - SAMPLE_MEMBERS.indexOf(b)) * direction,
    );
  }, [search, sort]);

  return (
    <GallerySection id="table" screen="A-A01b-Table" title={t('admin.design.table_filters')}>
      <Specimen title={t('admin.design.filter_label')}>
        <FilterBar
          label={t('admin.design.filter_label')}
          search={{
            value: search,
            onChange: setSearch,
            label: t('admin.design.search_label'),
            placeholder: t('admin.design.search_placeholder'),
          }}
          chips={chips.map((key) => ({
            id: key,
            label: t(key),
            removeLabel: t('admin.design.remove_filter', { filter: t(key) }),
          }))}
          onRemoveChip={(id) => setChips((current) => current.filter((key) => key !== id))}
          onClearAll={() => {
            setChips([]);
            setSearch('');
          }}
          moreFilters={{
            title: t('admin.design.more_filters_title'),
            content: (
              <DateRangeFilter
                label={t('admin.design.joined')}
                value={range}
                onChange={setRange}
                // P-1348 (GAP-MOD00-05): the console's display zone, as the pages use it.
                timeZone={zone.zone}
                timeZoneLabel={zone.label}
                labels={dateRangeLabels()}
              />
            ),
          }}
          actions={
            <Button variant="secondary" size="compact">
              {t('admin.common.save_view')}
            </Button>
          }
          labels={filterBarLabels()}
        />
      </Specimen>

      <Specimen title={t('admin.design.table_state')}>
        <div
          role="group"
          aria-label={t('admin.design.table_state')}
          className="mb-4 flex flex-wrap gap-2"
        >
          {VIEWS.map(([value, key]) => (
            <Button
              key={value}
              variant={view === value ? 'primary' : 'secondary'}
              size="compact"
              aria-pressed={view === value}
              data-testid={`design.table.view.${value}`}
              onClick={() => setView(value)}
            >
              {t(key)}
            </Button>
          ))}
        </div>

        {view === 'error' ? (
          <ErrorState
            title={t('admin.design.table_error_title')}
            message={t('admin.design.table_error_body')}
            requestId={SAMPLE_REQUEST_ID}
            onRetry={() => setView('table')}
            labels={errorStateLabels()}
          />
        ) : view === 'empty' ? (
          <EmptyState
            title={t('admin.design.table_empty_title')}
            body={t('admin.design.table_empty_body')}
            headingLevel={4}
            actions={
              <Button variant="secondary" onClick={() => setView('table')}>
                {t('admin.common.clear_all')}
              </Button>
            }
          />
        ) : (
          <LoadingRegion
            loading={view === 'loading'}
            label={t('admin.design.table_loading')}
            skeleton={
              <div className="flex flex-col gap-3">
                {SAMPLE_MEMBERS.map((member) => (
                  <Skeleton key={member.id} className="h-12 compact:h-9" />
                ))}
              </div>
            }
          >
            {selected.size > 0 ? (
              <div
                role="status"
                className="mb-2 flex flex-wrap items-center gap-3 rounded-sm border border-border-strong bg-surface p-2"
              >
                <span className="text-body-sm font-semibold">
                  {t('admin.design.bulk_selected', { count: selected.size })}
                </span>
                <Button variant="secondary" size="compact">
                  {t('admin.design.bulk_tag')}
                </Button>
              </div>
            ) : null}
            <DataTable
              data-testid="design.table"
              caption={t('admin.design.table_caption')}
              columns={columns}
              rows={rows}
              getRowId={(row) => row.id}
              getRowLabel={rowLabel}
              sort={sort}
              onSortChange={setSort}
              selectedIds={selected}
              onSelectedIdsChange={setSelected}
              hiddenColumnIds={hidden}
              onHiddenColumnIdsChange={setHidden}
              onOpenRow={(row) => setOpened(row)}
              rowActions={(row) => (
                <Button variant="ghost" size="compact" onClick={() => setOpened(row)}>
                  {t('admin.design.claim_row', { row: rowLabel(row) })}
                </Button>
              )}
              pager={{
                summary: t('admin.common.showing_range', {
                  from: rows.length === 0 ? 0 : 1,
                  to: rows.length,
                  total: '1,200',
                }),
                hasPrevious: false,
                hasNext: true,
                onPrevious: () => undefined,
                onNext: () => undefined,
              }}
              labels={dataTableLabels(rows.length)}
            />
          </LoadingRegion>
        )}
      </Specimen>

      <DetailDrawer
        open={opened !== undefined}
        onOpenChange={(open) => !open && setOpened(undefined)}
        title={opened ? rowLabel(opened) : ''}
        status={
          opened ? (
            <StatusBadge tone={STATUS[opened.status][0]}>{t(STATUS[opened.status][1])}</StatusBadge>
          ) : null
        }
        closeLabel={t('admin.common.close')}
        data-testid="design.drawer"
        actions={
          <Button variant="secondary" size="compact">
            {t('admin.design.open_full_page')}
          </Button>
        }
      >
        {opened ? (
          <KeyValueList
            copiedLabel={t('admin.common.copied')}
            items={[
              {
                id: 'id',
                label: t('admin.design.kv_short_id'),
                value: opened.id,
                code: true,
                copy: { value: opened.id, label: t('admin.design.copy_short_id') },
              },
              { id: 'city', label: t('admin.design.kv_city'), value: opened.city },
              { id: 'joined', label: t('admin.design.kv_joined'), value: opened.joined },
            ]}
          />
        ) : null}
      </DetailDrawer>
    </GallerySection>
  );
};
