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
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useCityNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { SpotlightActionDialog } from '../engagement/spotlight-action-dialog';
import {
  ACTION_LABEL,
  spotlightListKey,
  useSpotlightActions,
} from '../engagement/spotlight-actions';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { call, problemOf } from '../lib/problem';
import { useValidSearch } from '../lib/route-search';
import {
  actionsFor,
  addWeeks,
  citySource,
  mondayOf,
  ROTATIONS,
  spotlightSearch,
  turnsOf,
  weekLabel,
  type Rotation,
  type SpotlightAction,
  type SpotlightSearch,
  type SpotlightTurn,
} from '../lib/spotlight';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A24 `/engagement/spotlight` (MOD-07-ADM-02, P-0894; TRX-669; coordinator rulings of
// 24 Dec 2026): a rotation week and a city choose the turns (`GET /admin/v1/spotlight`); tabs show
// rotation 1, 2 and 3 by number only, with no days, times or schedule note (GAP-MOD07-05,
// GAP-MOD07-29); each turn shows its member, position, Gold priority, start, end, status,
// impressions and likes received. A scheduled turn can be skipped or cancelled with a reason; the
// rest are read-only. The city choices are the markets list (config.markets), else the cities the
// admin holds spotlight.manage in, else a typed city id. No feature-flag state is shown. Needs
// spotlight.manage.

export const Route = createFileRoute('/engagement/spotlight')({
  validateSearch: spotlightSearch,
  component: Spotlight,
});

const STATUS_TONE: Record<string, 'warning' | 'success' | 'neutral' | 'error' | 'info'> = {
  scheduled: 'info',
  live: 'success',
  done: 'neutral',
  skipped: 'warning',
  cancelled: 'error',
};

function Spotlight() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { me, holds } = useHolds();
  const markets = useCityNames(true);
  const scopes = me?.permissions.find((item) => item.key === 'spotlight.manage')?.scopes ?? [];
  const source = citySource(holds('config.markets'), scopes);
  const week = search.week ?? mondayOf(new Date());
  const rotation: Rotation = search.rotation ?? 1;
  // One city the admin holds is the only choice, so it is chosen.
  const city =
    search.city_id ??
    (source.kind === 'scopes' && source.ids.length === 1 ? source.ids[0] : undefined);
  const [typed, setTyped] = useState(search.city_id === undefined ? '' : String(search.city_id));
  const [pending, setPending] = useState<{ action: SpotlightAction; turn: SpotlightTurn } | null>(
    null,
  );
  const { run, busy } = useSpotlightActions();

  const query = useQuery({
    queryKey: [...spotlightListKey, week, city],
    queryFn: () =>
      call(
        api.GET('/admin/v1/spotlight', { params: { query: { week, city_id: city! } as never } }),
      ),
    enabled: city !== undefined,
    retry: false,
    placeholderData: keepPreviousData,
  });

  const update = (next: SpotlightSearch) =>
    void navigate({ search: spotlightSearch(next as Record<string, unknown>), replace: true });
  const setCity = (value: string) => {
    const next: SpotlightSearch = { ...search };
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) next.city_id = id;
    else delete next.city_id;
    update(next);
  };

  const cityName = (id: number) =>
    markets.names.get(String(id)) ?? t('admin.spotlight.city_id', { id });
  const rows = turnsOf(query.data?.items ?? [], rotation);
  const outOfScope = query.isError && problemOf(query.error).reason === 'not_found';

  const columns: DataTableColumn<SpotlightTurn>[] = [
    {
      id: 'member',
      header: t('admin.spotlight.column_member'),
      priority: true,
      cell: (turn) => (
        <span className="inline-flex items-center gap-2" data-testid="spotlight.member">
          {turn.photo.url ? (
            <img
              src={turn.photo.url}
              alt={t('admin.spotlight.photo')}
              className="size-8 rounded-full object-cover"
            />
          ) : (
            <span
              role="img"
              aria-label={t('admin.spotlight.no_photo')}
              className="inline-block size-8 rounded-full border border-line"
            />
          )}
          <span className="font-bold">{turn.nickname ?? t('admin.spotlight.no_nickname')}</span>
        </span>
      ),
    },
    {
      id: 'position',
      header: t('admin.spotlight.column_position'),
      cell: (turn) => (
        <span className="font-mono" data-testid="spotlight.position">
          {turn.position ?? '—'}
        </span>
      ),
    },
    {
      id: 'priority',
      header: t('admin.spotlight.column_priority'),
      cell: (turn) =>
        turn.is_priority ? (
          <span data-testid="spotlight.priority">
            <TierBadge tier="gold">{t('admin.spotlight.gold_first')}</TierBadge>
          </span>
        ) : (
          '—'
        ),
    },
    {
      id: 'starts',
      header: t('admin.spotlight.column_starts'),
      cell: (turn) => formatDayTime(turn.starts_at),
    },
    {
      id: 'ends',
      header: t('admin.spotlight.column_ends'),
      cell: (turn) => formatDayTime(turn.ends_at),
    },
    {
      id: 'status',
      header: t('admin.spotlight.column_status'),
      cell: (turn) => (
        <span data-testid="spotlight.status">
          <StatusBadge tone={STATUS_TONE[turn.status] ?? 'neutral'}>
            {t(`admin.spotlight.status_${turn.status}` as MessageKey)}
          </StatusBadge>
        </span>
      ),
    },
    {
      id: 'impressions',
      header: t('admin.spotlight.column_impressions'),
      cell: (turn) => (
        <span className="font-mono" data-testid="spotlight.impressions">
          {turn.impressions}
        </span>
      ),
    },
    {
      id: 'likes',
      header: t('admin.spotlight.column_likes'),
      cell: (turn) => (
        <span className="font-mono" data-testid="spotlight.likes">
          {turn.likes_received}
        </span>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.spotlight.title')}
        description={t('admin.spotlight.description')}
        crumbs={breadcrumbsFor('/engagement/spotlight')}
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <div
          className="inline-flex items-center gap-2"
          role="group"
          aria-label={t('admin.spotlight.week')}
        >
          <Button
            variant="secondary"
            size="compact"
            onClick={() => update({ ...search, week: addWeeks(week, -1) })}
            data-testid="spotlight.week_previous"
          >
            {t('admin.spotlight.week_previous')}
          </Button>
          <span className="text-body-sm font-bold" data-testid="spotlight.week">
            {t('admin.spotlight.week_of', { date: weekLabel(week) })}
          </span>
          <Button
            variant="secondary"
            size="compact"
            onClick={() => update({ ...search, week: addWeeks(week, 1) })}
            data-testid="spotlight.week_next"
          >
            {t('admin.spotlight.week_next')}
          </Button>
          {week !== mondayOf(new Date()) ? (
            <Button
              variant="ghost"
              size="compact"
              onClick={() => {
                const next = { ...search };
                delete next.week;
                update(next);
              }}
              data-testid="spotlight.week_now"
            >
              {t('admin.spotlight.week_now')}
            </Button>
          ) : null}
        </div>
        {source.kind === 'field' ? (
          <form
            className="inline-flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setCity(typed.trim());
            }}
          >
            <label className="inline-flex flex-col gap-1 text-body-sm font-bold">
              {t('admin.spotlight.city_id_label')}
              <TextInput
                value={typed}
                inputMode="numeric"
                maxLength={9}
                frameClassName="w-32"
                aria-describedby="spotlight-city-note"
                onChange={(event) => setTyped(event.target.value)}
                data-testid="spotlight.city_field"
              />
            </label>
            <Button type="submit" variant="secondary" data-testid="spotlight.city_go">
              {t('admin.spotlight.city_go')}
            </Button>
            <p
              id="spotlight-city-note"
              className="text-caption text-fg-2"
              data-testid="spotlight.city_note"
            >
              {t('admin.spotlight.city_note')}
            </p>
          </form>
        ) : (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.spotlight.city')}
            <Select
              value={city === undefined ? '' : String(city)}
              frameClassName="w-48"
              data-testid="spotlight.city"
              onChange={(event) => setCity(event.target.value)}
            >
              <option value="">{t('admin.spotlight.city_choose')}</option>
              {source.kind === 'markets'
                ? markets.cities.map((item) => (
                    <option key={item.id} value={String(item.id)}>
                      {item.name}
                    </option>
                  ))
                : source.ids.map((id) => (
                    <option key={id} value={String(id)}>
                      {cityName(id)}
                    </option>
                  ))}
            </Select>
          </label>
        )}
      </div>
      <div className="mb-3">
        <SegmentedControl
          label={t('admin.spotlight.rotations')}
          value={String(rotation)}
          onChange={(value) => update({ ...search, rotation: Number(value) as Rotation })}
          options={ROTATIONS.map((value) => ({
            value: String(value),
            label: t('admin.spotlight.rotation', { n: value }),
          }))}
          data-testid="spotlight.rotations"
        />
      </div>
      {city === undefined ? (
        <div data-testid="spotlight.no_city">
          <EmptyState title={t('admin.spotlight.choose_city')} />
        </div>
      ) : query.isPending ? (
        <Loading />
      ) : outOfScope ? (
        <div data-testid="spotlight.out_of_scope">
          <EmptyState title={t('admin.spotlight.city_out_of_scope')} />
        </div>
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.spotlight.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="spotlight.empty">
          <EmptyState title={t('admin.spotlight.empty', { n: rotation })} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.spotlight.caption', { n: rotation })}
          columns={columns}
          rows={rows}
          getRowId={(turn) => turn.id}
          getRowLabel={(turn) => turn.nickname ?? t('admin.spotlight.no_nickname')}
          rowActions={(turn) => (
            <span className="inline-flex flex-wrap gap-1">
              {actionsFor(turn).map((action) => (
                <Button
                  key={action}
                  variant={action === 'cancel' ? 'destructive-outline' : 'secondary'}
                  size="compact"
                  onClick={() => setPending({ action, turn })}
                  data-testid={`spotlight.action.${action}`}
                >
                  {t(ACTION_LABEL[action])}
                </Button>
              ))}
            </span>
          )}
          labels={dataTableLabels<SpotlightTurn>(rows.length)}
          data-testid="spotlight.table"
        />
      )}
      {pending ? (
        <SpotlightActionDialog
          action={pending.action}
          turn={pending.turn}
          busy={busy}
          onClose={() => setPending(null)}
          onConfirm={(reason) => {
            void run(pending.action, pending.turn, reason).then((outcome) => {
              if (outcome !== 'cancelled') setPending(null);
            });
          }}
        />
      ) : null}
    </>
  );
}
