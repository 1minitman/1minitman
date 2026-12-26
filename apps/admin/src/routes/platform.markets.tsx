import {
  Button,
  Checkbox,
  DataTable,
  Dialog,
  EmptyState,
  Notice,
  SegmentedControl,
  StatusBadge,
  useGroupError,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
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
} from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  CITY_STATUSES,
  centreText,
  cityStatusLabel,
  countryName,
  defaultTarget,
  emergencyNote,
  hasVerifiedEmergency,
  languagesInOrder,
  marketText,
  opens,
  requestedStatus,
  statusEffect,
  statusErrors,
  statusWord,
  type City,
  type Country,
  type Language,
  type MarketAccepted,
  type StatusDraft,
  type StatusField,
} from '../lib/markets';
import { problemMessage, problemOf } from '../lib/problem';
import { adminName, hoursLeft, shortId } from '../lib/rbac';
import { isStepUpCancelled } from '../platform/config-queries';
import { PendingBadge, platformCrumbs } from '../platform/flag-ui';
import {
  citiesQuery,
  cityQuery,
  countriesQuery,
  languagesQuery,
  useCityRequests,
  useCityStatusWrite,
  useCountryNames,
} from '../platform/network-queries';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';
import { useValidSearch } from '../lib/route-search';

// Admin spec A31 `/platform/markets` (MOD-02-ADM-02a), board A31g: countries, cities and
// languages. The one change made here is a city's market status (GAP-MOD02-69), a request a second
// admin approves, sent with the city's version and behind "Confirm it's you". Opening a city
// (live or beta) needs the legal review ticked (GAP-MOD02-70, console only) and warns when its
// country has no verified emergency number (rule 23, GAP-MOD02-72). Country and language rows are
// read-only (GAP-MOD02-69, -73); names need `i18n.manage` (GAP-MOD02-67). Changing a status needs
// 1024 px (Q17).

const TABS = ['countries', 'cities', 'languages'] as const;
type Tab = (typeof TABS)[number];

interface MarketsSearch {
  tab?: Tab;
}

export const Route = createFileRoute('/platform/markets')({
  validateSearch: (raw: Record<string, unknown>): MarketsSearch =>
    typeof raw.tab === 'string' && (TABS as readonly string[]).includes(raw.tab)
      ? { tab: raw.tab as Tab }
      : {},
  component: Markets,
});

function Markets() {
  const { tab = 'countries' } = useValidSearch(Route);
  const navigate = useNavigate();
  const wide = useMediaQuery('(min-width: 1024px)');
  const countries = useQuery(countriesQuery);
  const names = useCountryNames();
  const { sent, add } = useSent();
  const [warnings, setWarnings] = useState<MarketAccepted['warnings']>([]);

  return (
    <>
      <PageHeader
        title={t('admin.markets.title')}
        description={t('admin.markets.description')}
        crumbs={platformCrumbs({ label: t('admin.markets.title') })}
      />
      <SentNotices sent={sent} />
      {warnings.map((warning) => (
        <div key={warning.code} className="mb-4" data-testid="markets.warning">
          <Notice live tone="warning" title={t('admin.markets.warning_sent')}>
            {warning.detail}
          </Notice>
        </div>
      ))}
      <CityRequestNotices />
      <SegmentedControl
        label={t('admin.markets.tabs_label')}
        options={TABS.map((value) => ({ value, label: t(`admin.markets.tab_${value}`) }))}
        value={tab}
        onChange={(next) => void navigate({ to: '/platform/markets', search: { tab: next } })}
        data-testid="markets.tabs"
      />
      <div className="mt-4">
        {countries.isError ? (
          <LoadFailed
            title={t('admin.markets.load_failed')}
            error={countries.error}
            onRetry={() => void countries.refetch()}
          />
        ) : countries.isPending ? (
          <Loading />
        ) : tab === 'countries' ? (
          <CountryTable rows={countries.data} names={names} />
        ) : tab === 'cities' ? (
          <Cities
            countries={countries.data}
            names={names}
            wide={wide}
            onSent={(accepted) => {
              add([accepted]);
              setWarnings(accepted.warnings);
            }}
          />
        ) : (
          <Languages />
        )}
      </div>
    </>
  );
}

/** Each city change still waiting: the city, the status asked for, who sent it, when it expires. */
function CityRequestNotices() {
  const { requests, onlyMine } = useCityRequests();
  const admins = useAdminNames().names;
  if (requests.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="markets.pending">
      {requests.map((request) => {
        const to = requestedStatus(request.payload);
        return (
          <Notice
            key={request.id}
            tone="warning"
            title={t(onlyMine ? 'admin.flags.pending_title_mine' : 'admin.flags.pending_title')}
            action={<ViewRequest id={request.id} />}
          >
            <RequestCity id={request.target_id} />
            {to ? ` ${t('admin.markets.request_to', { status: statusWord(to) })}` : ''} ·{' '}
            {t('admin.flags.pending_sentence', {
              admin: adminName(request.requested_by, admins),
              hours: hoursLeft(request.expires_at),
            })}{' '}
            · <span className="font-mono">{shortId(request.id)}</span>
          </Notice>
        );
      })}
    </div>
  );
}

/** The city a request is for, by name once read; its id until then or when it cannot be. */
function RequestCity({ id }: { id: string | null }) {
  const valid = id !== null && /^[1-9][0-9]*$/.test(id);
  const query = useQuery({ ...cityQuery(Number(id)), enabled: valid });
  return <span className="font-bold">{query.data?.row.name ?? id ?? ''}</span>;
}

function CountryTable({
  rows,
  names,
}: {
  rows: readonly Country[];
  names: ReadonlyMap<string, string>;
}) {
  const admins = useAdminNames().names;
  const columns: DataTableColumn<Country>[] = [
    {
      id: 'country',
      header: t('admin.markets.column_country'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-col">
          <span className="font-bold">{countryName(row, names)}</span>
          <span className="font-mono text-fg-2">{row.iso2}</span>
        </span>
      ),
    },
    { id: 'dial', header: t('admin.markets.column_dial'), cell: (row) => row.dial_code },
    {
      id: 'emergency',
      header: t('admin.markets.column_emergency'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-col">
          <span className="font-bold">
            {row.emergency_number ?? t('admin.markets.emergency_none')}
          </span>
          <span className="text-fg-2" data-testid="markets.emergency-note">
            {emergencyNote(row, admins)}
          </span>
        </span>
      ),
    },
    {
      id: 'market',
      header: t('admin.markets.column_market'),
      cell: (row) => (
        <StatusBadge form={row.is_launch_market ? 'solid' : 'dashed'}>
          {marketText(row)}
        </StatusBadge>
      ),
    },
    {
      id: 'international',
      header: t('admin.markets.column_international'),
      cell: (row) => t(row.allows_international ? 'admin.markets.yes' : 'admin.markets.no'),
    },
    {
      id: 'locale',
      header: t('admin.markets.column_language'),
      cell: (row) => <span className="font-mono">{row.default_locale}</span>,
    },
    { id: 'tz', header: t('admin.markets.column_timezone'), cell: (row) => row.timezone_default },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.markets.countries_empty')} />;
  return (
    <DataTable
      caption={t('admin.markets.countries_caption', {
        count: rows.length,
        launch: rows.filter((row) => row.is_launch_market).length,
      })}
      columns={columns}
      rows={[...rows]}
      getRowId={(row) => row.iso2}
      getRowLabel={(row) => countryName(row, names)}
      labels={dataTableLabels<Country>(rows.length)}
      data-testid="markets.countries"
    />
  );
}

function Cities({
  countries,
  names,
  wide,
  onSent,
}: {
  countries: readonly Country[];
  names: ReadonlyMap<string, string>;
  wide: boolean;
  onSent: (accepted: MarketAccepted) => void;
}) {
  const { holds } = useHolds();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(citiesQuery(cursor));
  const { pendingFor } = useCityRequests();
  const [changing, setChanging] = useState<City>();
  const canChange = wide && holds('config.markets');
  const countryOf = (iso2: string) => countries.find((row) => row.iso2 === iso2);

  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.markets.cities_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (query.isPending) return <Loading />;
  const rows = query.data.items;
  const columns: DataTableColumn<City>[] = [
    {
      id: 'city',
      header: t('admin.markets.column_city'),
      priority: true,
      cell: (row) => <span className="font-bold">{row.name}</span>,
    },
    {
      id: 'country',
      header: t('admin.markets.column_country'),
      cell: (row) => {
        const country = countryOf(row.country);
        return country ? countryName(country, names) : row.country;
      },
    },
    { id: 'area', header: t('admin.markets.column_area'), cell: (row) => row.admin_area ?? '—' },
    {
      id: 'status',
      header: t('admin.markets.column_status'),
      priority: true,
      cell: (row) => {
        const asked = pendingFor(String(row.id))
          .map((request) => requestedStatus(request.payload))
          .find((status) => status !== null);
        return (
          <span className="flex flex-wrap items-center gap-1" data-testid="markets.city-status">
            <span>{cityStatusLabel(row.market_status)}</span>
            {pendingFor(String(row.id)).length > 0 ? (
              asked ? (
                <StatusBadge form="dashed">
                  {t('admin.markets.status_requested', { status: statusWord(asked) })}
                </StatusBadge>
              ) : (
                <PendingBadge />
              )
            ) : null}
          </span>
        );
      },
    },
    { id: 'tz', header: t('admin.markets.column_timezone'), cell: (row) => row.timezone },
    {
      id: 'centre',
      header: t('admin.markets.column_centre'),
      cell: (row) => <span className="font-mono">{centreText(row)}</span>,
    },
  ];
  if (canChange) {
    columns.push({
      id: 'actions',
      header: t('admin.markets.column_actions'),
      cell: (row) => (
        <Button
          variant="secondary"
          size="compact"
          onClick={() => setChanging(row)}
          aria-label={t('admin.markets.change_label', { city: row.name })}
          data-testid="markets.change"
        >
          {t('admin.markets.change')}
        </Button>
      ),
    });
  }
  return (
    <>
      {rows.length === 0 ? (
        <EmptyState title={t('admin.markets.cities_empty')} />
      ) : (
        <DataTable
          caption={t('admin.markets.cities_caption', { count: rows.length })}
          columns={columns}
          rows={rows}
          getRowId={(row) => String(row.id)}
          getRowLabel={(row) => row.name}
          labels={dataTableLabels<City>(rows.length)}
          data-testid="markets.cities"
          {...(query.data.next_cursor || query.data.prev_cursor
            ? {
                pager: {
                  summary: '',
                  hasPrevious: query.data.prev_cursor !== null,
                  hasNext: query.data.next_cursor !== null,
                  onPrevious: () => setCursor(query.data.prev_cursor ?? undefined),
                  onNext: () => setCursor(query.data.next_cursor ?? undefined),
                },
              }
            : {})}
        />
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.markets.larger_screen')} /> : null}
      {changing ? (
        <StatusDialog
          city={changing}
          country={countryOf(changing.country)}
          names={names}
          onClose={() => setChanging(undefined)}
          onSent={(accepted) => {
            setChanging(undefined);
            onSent(accepted);
          }}
        />
      ) : null}
    </>
  );
}

const FIELD_ID: Record<StatusField, string> = {
  status: 'market-status',
  legal: 'market-legal',
  reason: 'market-reason',
};

/**
 * "Move <city> to <status>?": the city read with its version, the status chosen, what it means
 * for members, rule 23's warning, the legal review and a reason.
 */
function StatusDialog({
  city,
  country,
  names,
  onClose,
  onSent,
}: {
  city: City;
  country: Country | undefined;
  names: ReadonlyMap<string, string>;
  onClose: () => void;
  onSent: (accepted: MarketAccepted) => void;
}) {
  const query = useQuery(cityQuery(city.id));
  const write = useCityStatusWrite();
  const toast = useToast();
  const [draft, setDraft] = useState<StatusDraft>(() => ({
    status: defaultTarget(city.market_status),
    legal: false,
    reason: '',
  }));
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  const current = query.data?.row ?? city;
  const errors = statusErrors(current, draft);
  const errorOf = (field: StatusField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  // P-1079 (TRX-855): the status and legal-review errors are tied to their controls, so they are
  // read when focus reaches them.
  const statusError = useGroupError(errorOf('status'));
  const legalError = useGroupError(errorOf('legal'));
  const countryText = country ? countryName(country, names) : city.country;
  const target = draft.status;
  const title = t('admin.markets.dialog_title', { city: city.name, status: statusWord(target) });

  const submit = () => {
    setTried(true);
    if (!query.data) return;
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    write.mutate(
      { id: city.id, etag: query.data.etag, status: target, reason: draft.reason.trim() },
      {
        onSuccess: onSent,
        onError: (failure) => {
          if (isStepUpCancelled(failure)) return;
          const problem = problemOf(failure);
          toast.show({
            tone: 'error',
            message:
              problem.reason === 'precondition_failed'
                ? t('admin.markets.refused_changed')
                : problemMessage(problem),
          });
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !write.isPending) onClose();
      }}
      title={title}
      closeLabel={t('admin.common.close')}
      data-testid="markets.dialog"
    >
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.markets.city_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <ErrorSummary
            focused
            errors={
              tried
                ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
                : []
            }
          />
          <div id={FIELD_ID.status} tabIndex={-1} className="flex flex-col gap-1">
            <SegmentedControl
              label={t('admin.markets.field_status')}
              options={CITY_STATUSES.map((value) => ({ value, label: cityStatusLabel(value) }))}
              value={target}
              onChange={(next) => setDraft((d) => ({ ...d, status: next }))}
              {...statusError.group}
              data-testid="markets.status"
            />
            <p className="text-fg-2">
              {t('admin.markets.status_today', {
                city: city.name,
                status: cityStatusLabel(current.market_status),
              })}
            </p>
            {errorOf('status') ? (
              <p id={statusError.errorId} className="text-error">
                {errorOf('status')}
              </p>
            ) : null}
          </div>
          <p data-testid="markets.effect">{statusEffect(target, city.name)}</p>
          {opens(target) && !hasVerifiedEmergency(country) ? (
            <div data-testid="markets.rule23">
              <Notice
                live
                tone="warning"
                title={t('admin.markets.rule23_title', { country: countryText })}
              >
                {t('admin.markets.rule23_body', { city: city.name })}
              </Notice>
            </div>
          ) : null}
          {opens(target) ? (
            <fieldset className="flex flex-col gap-1">
              <legend className="font-bold">{t('admin.markets.legal_heading')}</legend>
              <p className="text-fg-2">{t('admin.markets.legal_hint')}</p>
              <label className="flex items-center gap-2">
                <Checkbox
                  id={FIELD_ID.legal}
                  {...legalError.group}
                  checked={draft.legal}
                  onChange={(event) => {
                    const legal = event.target.checked;
                    setDraft((d) => ({ ...d, legal }));
                  }}
                  data-testid="markets.legal"
                />
                {t('admin.markets.legal_done', { country: countryText })}
              </label>
              {errorOf('legal') ? (
                <p id={legalError.errorId} className="text-error">
                  {errorOf('legal')}
                </p>
              ) : null}
            </fieldset>
          ) : null}
          <ReasonField
            id={FIELD_ID.reason}
            value={draft.reason}
            onChange={(reason) => setDraft((d) => ({ ...d, reason }))}
            error={errorOf('reason')}
          />
          <div className="flex flex-col gap-2">
            <span className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={onClose} data-testid="markets.cancel">
                {t('admin.common.cancel')}
              </Button>
              <Button onClick={submit} disabled={write.isPending} data-testid="markets.send">
                {t('admin.markets.send')}
              </Button>
            </span>
            <p className="text-fg-2">
              {tried && errors.length > 0
                ? t('admin.markets.send_fix')
                : t('admin.markets.send_why')}
            </p>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function Languages() {
  const query = useQuery(languagesQuery);
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.markets.languages_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (query.isPending) return <Loading />;
  const rows = languagesInOrder(query.data.items);
  const yesNo = (value: boolean) => t(value ? 'admin.markets.yes' : 'admin.markets.no');
  const columns: DataTableColumn<Language>[] = [
    {
      id: 'code',
      header: t('admin.markets.column_code'),
      priority: true,
      cell: (row) => <span className="font-mono">{row.code}</span>,
    },
    {
      id: 'name',
      header: t('admin.markets.column_name'),
      priority: true,
      cell: (row) => row.native_name,
    },
    {
      id: 'aliases',
      header: t('admin.markets.column_aliases'),
      cell: (row) => (row.aliases.length > 0 ? row.aliases.join(', ') : '—'),
    },
    {
      id: 'app',
      header: t('admin.markets.column_app_language'),
      cell: (row) => yesNo(row.is_app_locale),
    },
    {
      id: 'popularity',
      header: t('admin.markets.column_popularity'),
      cell: (row) => row.popularity,
    },
    { id: 'active', header: t('admin.markets.column_active'), cell: (row) => yesNo(row.is_active) },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.markets.languages_empty')} />;
  return (
    <DataTable
      caption={t('admin.markets.languages_caption', {
        count: rows.length,
        app: rows.filter((row) => row.is_app_locale).length,
      })}
      columns={columns}
      rows={rows}
      getRowId={(row) => row.code}
      getRowLabel={(row) => row.native_name}
      labels={dataTableLabels<Language>(rows.length)}
      data-testid="markets.languages"
    />
  );
}
