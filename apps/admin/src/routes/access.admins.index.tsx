import {
  Button,
  DataTable,
  EmptyState,
  Field,
  FilterBar,
  Notice,
  Select,
  StatusBadge,
  TextInput,
  type DataTableColumn,
  type FilterChip,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { ADMINS_PAGE_SIZE, adminsListQuery } from '../access/admin-queries';
import { rolesQuery, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import {
  ADMIN_STATUSES,
  INACTIVE_DAYS,
  STATUS_LABEL,
  adminsSearch,
  countryCode,
  hasMfaGap,
  inviteState,
  isFiltered,
  mfaText,
  statusBadge,
  whenText,
  type AdminUser,
  type AdminsSearch,
} from '../lib/admins';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels, filterBarLabels } from '../lib/labels';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A08 `/access/admins` (MOD-01-ADM-06a), read only. Every filter and the sort are URL
// parameters with the contract's bounds (`AdminUserListQuerySchema`). An admin with no live
// second factor raises the banner. Inviting and every change to an admin come in MOD-01-ADM-06b.

export const Route = createFileRoute('/access/admins/')({
  validateSearch: adminsSearch,
  component: Admins,
});

type FilterKey = Exclude<keyof AdminsSearch, 'sort' | 'q'>;
const FILTER_LABEL: Record<FilterKey, MessageKey> = {
  status: 'admin.admins.filter_status',
  role: 'admin.admins.filter_role',
  country: 'admin.admins.filter_country',
  mfa_gap: 'admin.admins.filter_mfa',
  inactive_days: 'admin.admins.filter_inactive',
};

function Admins() {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { me, holds } = useHolds();
  const roles = useQuery({ ...rolesQuery, enabled: holds('roles.read') });
  const roleNames = new Map((roles.data?.items ?? []).map((role) => [role.key, role.name]));
  const [cursor, setCursor] = usePageCursor(search);
  const query = useQuery({
    ...adminsListQuery(search, cursor),
    enabled: me !== undefined,
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;
  // Invites are judged against the time the page was read.
  const now = query.dataUpdatedAt;

  const update = (next: AdminsSearch) => {
    setCursor(undefined);
    void navigate({ search: next, replace: true });
  };

  const chipValue = (key: FilterKey, value: string) => {
    if (key === 'status') return t(STATUS_LABEL[value as AdminUser['status']]);
    if (key === 'role') return roleNames.get(value) ?? value;
    if (key === 'mfa_gap') {
      return t(value === 'true' ? 'admin.admins.mfa_gap_only' : 'admin.admins.mfa_set_only');
    }
    if (key === 'inactive_days') return t('admin.admins.inactive_option', { days: value });
    return value;
  };
  const chips: FilterChip[] = (Object.keys(FILTER_LABEL) as FilterKey[]).flatMap((key) => {
    const value = search[key];
    if (!value) return [];
    const label = `${t(FILTER_LABEL[key])}: ${chipValue(key, value)}`;
    return [{ id: key, label, removeLabel: t('admin.admins.remove_filter', { filter: label }) }];
  });

  const columns: DataTableColumn<AdminUser>[] = [
    {
      id: 'name',
      header: t('admin.admins.column_name'),
      priority: true,
      cell: (admin) => (
        <span>
          <Link
            to="/access/admins/$adminId"
            params={{ adminId: admin.id }}
            className="font-bold underline"
            data-testid="admins.name"
          >
            {admin.display_name}
          </Link>
          {admin.id === me?.admin.id ? (
            <span className="ml-2 text-body-sm text-fg-2">{t('admin.admins.you')}</span>
          ) : null}
          <span className="block text-body-sm text-fg-2">{admin.full_name}</span>
        </span>
      ),
    },
    {
      id: 'email',
      header: t('admin.admins.column_email'),
      cell: (admin) => <span className="text-body-sm break-all">{admin.email}</span>,
    },
    {
      id: 'roles',
      header: t('admin.admins.column_roles'),
      cell: (admin) =>
        admin.roles.length === 0 ? (
          <span className="text-fg-2">{t('admin.admins.no_roles')}</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {admin.roles.map((role) => (
              <StatusBadge
                key={`${role.key}:${role.scope_value ?? ''}`}
                {...(role.is_break_glass
                  ? { tone: 'warning' as const, form: 'solid' as const }
                  : {})}
              >
                {role.is_break_glass
                  ? t('admin.admins.break_glass_role', { role: role.name })
                  : role.name}
              </StatusBadge>
            ))}
          </span>
        ),
    },
    {
      id: 'status',
      header: t('admin.admins.column_status'),
      priority: true,
      cell: (admin) => {
        const badge = statusBadge(admin.status);
        const invite = inviteState(admin, now);
        return (
          <span className="flex flex-col items-start gap-1">
            <StatusBadge tone={badge.tone} form={badge.form}>
              {badge.label}
            </StatusBadge>
            {invite ? (
              <span
                className={invite === 'expired' ? 'text-body-sm text-error' : 'text-body-sm'}
                data-testid="admins.invite"
              >
                {invite === 'expired'
                  ? t('admin.admins.invite_expired')
                  : t('admin.admins.invite_pending', {
                      time: whenText(admin.invite_expires_at),
                    })}
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'mfa',
      header: t('admin.admins.column_mfa'),
      cell: (admin) =>
        admin.mfa.gap ? (
          <StatusBadge tone="error" form="soft">
            {mfaText(admin.mfa)}
          </StatusBadge>
        ) : (
          <span className="text-body-sm">{mfaText(admin.mfa)}</span>
        ),
    },
    {
      id: 'last_login',
      header: t('admin.admins.column_last_login'),
      cell: (admin) => (
        <span className="whitespace-nowrap tabular-nums">{whenText(admin.last_login_at)}</span>
      ),
    },
    {
      id: 'last_activity',
      header: t('admin.admins.column_last_activity'),
      cell: (admin) => (
        <span className="whitespace-nowrap tabular-nums">{whenText(admin.last_activity_at)}</span>
      ),
    },
    {
      id: 'sessions',
      header: t('admin.admins.column_sessions'),
      cell: (admin) => <span className="tabular-nums">{admin.live_sessions}</span>,
    },
    {
      id: 'invited_by',
      header: t('admin.admins.column_invited_by'),
      cell: (admin) => admin.invited_by?.display_name ?? '—',
    },
  ];

  const onlyMe = rows.length > 0 && rows.every((admin) => admin.id === me?.admin.id);

  return (
    <>
      <PageHeader
        title={t('admin.admins.title')}
        description={t('admin.admins.description')}
        crumbs={accessCrumbs({ label: t('admin.admins.title') })}
        actions={
          holds('admins.manage') ? (
            <Button asChild>
              <Link to="/access/admins/invite" data-testid="admins.invite-action">
                {t('admin.admins.invite_action')}
              </Link>
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-x-6 gap-y-3">
        <Field label={t('admin.admins.sort')}>
          {(control) => (
            <Select
              {...control}
              value={search.sort ?? 'created_at:desc'}
              frameClassName="w-56"
              data-testid="admins.sort"
              onChange={(event) => {
                const { sort: _sort, ...rest } = search;
                update(
                  event.target.value === 'display_name:asc'
                    ? { ...rest, sort: 'display_name:asc' }
                    : rest,
                );
              }}
            >
              <option value="created_at:desc">{t('admin.admins.sort_newest')}</option>
              <option value="display_name:asc">{t('admin.admins.sort_name')}</option>
            </Select>
          )}
        </Field>
      </div>
      <FilterBar
        className="mb-4"
        label={t('admin.admins.filters_label')}
        search={{
          value: search.q ?? '',
          onChange: (value) => {
            const { q: _q, ...rest } = search;
            const q = value.trim();
            update(q ? { ...rest, q: q.slice(0, 254) } : rest);
          },
          label: t('admin.admins.search_label'),
          placeholder: t('admin.admins.search_placeholder'),
          isExactIdentifier: (value) => value.includes('@'),
        }}
        chips={chips}
        onRemoveChip={(id) => {
          const next = { ...search };
          delete next[id as FilterKey];
          update(next);
        }}
        onClearAll={() => update(search.sort ? { sort: search.sort } : {})}
        moreFilters={{
          title: t('admin.admins.more_filters'),
          content: (
            <AdminsFilterForm
              search={search}
              roles={(roles.data?.items ?? []).map((role) => ({ key: role.key, name: role.name }))}
              onApply={(next) => update({ ...search, ...next })}
            />
          ),
        }}
        labels={filterBarLabels()}
      />
      {hasMfaGap(rows) && search.mfa_gap !== 'true' ? (
        <div className="mb-4" data-testid="admins.mfa-banner">
          <Notice
            tone="error"
            title={t('admin.admins.mfa_banner_title')}
            action={
              <Button asChild variant="secondary" size="compact">
                <Link
                  to="/access/admins"
                  search={{ ...search, mfa_gap: 'true' }}
                  data-testid="admins.mfa-banner-link"
                >
                  {t('admin.admins.mfa_banner_link')}
                </Link>
              </Button>
            }
          >
            {t('admin.admins.mfa_banner_body')}
          </Notice>
        </div>
      ) : null}
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.admins.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="admins.empty">
          <EmptyState
            title={t(isFiltered(search) ? 'admin.admins.empty_filtered' : 'admin.admins.empty')}
          />
        </div>
      ) : (
        <>
          {onlyMe && !isFiltered(search) ? (
            <p className="mb-3 text-body-sm text-fg-2" data-testid="admins.only-you">
              {t('admin.admins.only_you')}
            </p>
          ) : null}
          <DataTable
            caption={t('admin.admins.caption')}
            columns={columns}
            rows={rows}
            getRowId={(admin) => admin.id}
            getRowLabel={(admin) => admin.display_name}
            labels={dataTableLabels<AdminUser>(ADMINS_PAGE_SIZE)}
            data-testid="admins.table"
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
        </>
      )}
    </>
  );
}

/** The filters beyond the search, picked in one go and applied together. */
function AdminsFilterForm({
  search,
  roles,
  onApply,
}: {
  search: AdminsSearch;
  roles: readonly { key: string; name: string }[];
  onApply: (next: AdminsSearch) => void;
}) {
  const [draft, setDraft] = useState<AdminsSearch>(search);
  const [country, setCountry] = useState(search.country ?? '');
  const [countryError, setCountryError] = useState(false);
  const set = <K extends FilterKey>(key: K, value: string) =>
    setDraft((current) => ({ ...current, [key]: value === '' ? undefined : value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const code = country.trim() === '' ? undefined : countryCode(country);
    if (country.trim() !== '' && !code) {
      setCountryError(true);
      return;
    }
    setCountryError(false);
    onApply({
      status: draft.status,
      role: draft.role,
      mfa_gap: draft.mfa_gap,
      inactive_days: draft.inactive_days,
      country: code,
    });
  };
  return (
    <form noValidate onSubmit={submit} className="grid gap-4" data-testid="admins.filters">
      <Field label={t(FILTER_LABEL.status)}>
        {(control) => (
          <Select
            {...control}
            value={draft.status ?? ''}
            data-testid="admins.filter.status"
            onChange={(event) => set('status', event.target.value)}
          >
            <option value="">{t('admin.admins.any')}</option>
            {ADMIN_STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(STATUS_LABEL[status])}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {roles.length > 0 ? (
        <Field label={t(FILTER_LABEL.role)}>
          {(control) => (
            <Select
              {...control}
              value={draft.role ?? ''}
              data-testid="admins.filter.role"
              onChange={(event) => set('role', event.target.value)}
            >
              <option value="">{t('admin.admins.any')}</option>
              {roles.map((role) => (
                <option key={role.key} value={role.key}>
                  {role.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
      ) : null}
      <Field label={t(FILTER_LABEL.mfa_gap)}>
        {(control) => (
          <Select
            {...control}
            value={draft.mfa_gap ?? ''}
            data-testid="admins.filter.mfa"
            onChange={(event) => set('mfa_gap', event.target.value)}
          >
            <option value="">{t('admin.admins.any')}</option>
            <option value="true">{t('admin.admins.mfa_gap_only')}</option>
            <option value="false">{t('admin.admins.mfa_set_only')}</option>
          </Select>
        )}
      </Field>
      <Field label={t(FILTER_LABEL.inactive_days)}>
        {(control) => (
          <Select
            {...control}
            value={draft.inactive_days ?? ''}
            data-testid="admins.filter.inactive"
            onChange={(event) => set('inactive_days', event.target.value)}
          >
            <option value="">{t('admin.admins.any')}</option>
            {INACTIVE_DAYS.map((days) => (
              <option key={days} value={days}>
                {t('admin.admins.inactive_option', { days })}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field
        label={t(FILTER_LABEL.country)}
        hint={t('admin.admins.country_hint')}
        {...(countryError ? { error: t('admin.admins.country_invalid') } : {})}
      >
        {(control) => (
          <TextInput
            {...control}
            value={country}
            maxLength={2}
            spellCheck={false}
            autoCapitalize="characters"
            data-testid="admins.filter.country"
            onChange={(event) => setCountry(event.target.value)}
          />
        )}
      </Field>
      <div>
        <Button type="submit" data-testid="admins.filters-apply">
          {t('admin.admins.apply_filters')}
        </Button>
      </div>
    </form>
  );
}
