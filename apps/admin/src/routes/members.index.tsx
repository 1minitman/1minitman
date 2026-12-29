import {
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Field,
  FilterBar,
  Select,
  StatusBadge,
  TextInput,
  TierBadge,
  type DataTableColumn,
  type FilterChip,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels, filterBarLabels } from '../lib/labels';
import {
  BLUR_PHOTOS_KEY,
  DATE_FILTERS,
  DEFAULT_PAGE_SIZE,
  MEMBER_ORDERS,
  MULTI_FILTERS,
  PAGE_SIZES,
  YES_NO_FILTERS,
  activeFilters,
  isContactIdentifier,
  isExactIdentifier,
  lastEight,
  memberSearch,
  pagingOnly,
  tierOf,
  withoutFilter,
  type MemberOrder,
  type MemberRow,
  type MemberSearch,
  type MultiFilter,
} from '../lib/members';
import { MemberBulkActions } from '../members/bulk-actions';
import { memberDirectoryQuery } from '../members/member-queries';
import { PageHeader } from '../shell/page-header';
import { useOnline } from '../shell/use-online';
import { SavedViews } from '../members/saved-views';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A09 `/members` (MOD-05-ADM-01, P-0688; MOD-05 plan §3.2 A09, §5). Every filter is a
// URL parameter. Rows carry no contact detail and only the age (rule 3); a scoped admin's list
// holds only their scope's members (rule 2), decided by the API; an identifier search is audited
// by the API with the query masked (rule 4). The shell refuses the page without `users.read`.
// A row opens the member's A10 screen (P-0689); Ctrl or Cmd opens it in a new tab. The order is
// sign-up, last active or nickname, either way (P-1207); "Add to saved list" is not offered
// (GAP-MOD05-17).

export const Route = createFileRoute('/members/')({
  validateSearch: memberSearch,
  component: MemberDirectory,
});

const FILTER_LABEL: Record<Exclude<keyof MemberSearch, 'q' | 'order' | 'limit'>, MessageKey> = {
  status: 'admin.members.filter_status',
  role: 'admin.members.filter_role',
  plan: 'admin.members.filter_plan',
  signup_path: 'admin.members.filter_signup_path',
  restriction: 'admin.members.filter_restriction',
  gender: 'admin.members.filter_gender',
  intention: 'admin.members.filter_intention',
  verified: 'admin.members.filter_verified',
  open_reports: 'admin.members.filter_open_reports',
  deletion_pending: 'admin.members.filter_deletion_pending',
  country: 'admin.members.filter_country',
  city: 'admin.members.filter_city',
  onboarding_step: 'admin.members.filter_onboarding_step',
  signed_up_from: 'admin.members.filter_signed_up_from',
  signed_up_to: 'admin.members.filter_signed_up_to',
  last_active_from: 'admin.members.filter_last_active_from',
  last_active_to: 'admin.members.filter_last_active_to',
};

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '—');

const chipValue = (value: unknown) => (Array.isArray(value) ? value.join(', ') : String(value));

const readBlur = () => {
  try {
    return localStorage.getItem(BLUR_PHOTOS_KEY) === 'true';
  } catch {
    return false;
  }
};

function MemberDirectory() {
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { holds } = useHolds();
  const online = useOnline();
  // A full email or phone is searched from memory only, never put in the URL (review of #663).
  const [contactQuery, setContactQuery] = useState<string | undefined>();
  const searched: MemberSearch = contactQuery ? { ...search, q: contactQuery } : search;
  const [cursor, setCursor] = usePageCursor(searched);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [blur, setBlur] = useState(readBlur);
  const query = useQuery({
    ...memberDirectoryQuery(searched, cursor),
    placeholderData: keepPreviousData,
  });

  const update = (next: MemberSearch) => {
    setCursor(undefined);
    setSelected(new Set());
    void navigate({ search: next, replace: true });
  };

  const chips: FilterChip[] = activeFilters(search).map((key) => {
    const label = `${t(FILTER_LABEL[key as keyof typeof FILTER_LABEL])}: ${chipValue(search[key])}`;
    return { id: key, label, removeLabel: t('admin.members.remove_filter', { filter: label }) };
  });

  const columns: DataTableColumn<MemberRow>[] = [
    {
      id: 'photo',
      header: t('admin.members.column_photo'),
      cell: (row) => (
        <span
          role="img"
          aria-label={t(row.has_photo ? 'admin.members.has_photo' : 'admin.members.no_photo')}
          className={`inline-block size-8 rounded-full border border-line ${
            row.has_photo ? (blur ? 'bg-fg-3 blur-sm' : 'bg-fg-3') : 'bg-transparent'
          }`}
          data-testid="members.photo"
        />
      ),
    },
    {
      id: 'nickname',
      header: t('admin.members.column_nickname'),
      priority: true,
      cell: (row) =>
        row.erased_at ? (
          <span className="text-fg-2" data-testid="members.erased">
            {t('admin.members.erased_on', { day: day(row.erased_at) })}
          </span>
        ) : (
          <span>
            <span className="font-bold">{row.nickname ?? '—'}</span>
            {row.age !== null ? <span className="text-fg-2">, {row.age}</span> : null}
          </span>
        ),
    },
    {
      id: 'id',
      header: t('admin.members.column_id'),
      cell: (row) => <span className="font-mono text-caption">{lastEight(row.id)}</span>,
    },
    {
      id: 'tier',
      header: t('admin.members.column_tier'),
      cell: (row) => (
        <TierBadge tier={tierOf(row)}>{t(`admin.members.plan_${row.plan}`)}</TierBadge>
      ),
    },
    {
      id: 'status',
      header: t('admin.members.column_status'),
      priority: true,
      cell: (row) => (
        <StatusBadge
          tone={
            row.status === 'banned' || row.status === 'suspended'
              ? 'error'
              : row.status === 'restricted'
                ? 'warning'
                : undefined
          }
        >
          {t(`admin.members.status_${row.status}`)}
        </StatusBadge>
      ),
    },
    {
      id: 'verified',
      header: t('admin.members.column_verified'),
      cell: (row) => t(row.verified ? 'admin.members.yes' : 'admin.members.no'),
    },
    {
      id: 'place',
      header: t('admin.members.column_place'),
      cell: (row) => [row.city, row.country].filter(Boolean).join(', ') || '—',
    },
    {
      id: 'signed_up',
      header: t('admin.members.column_signed_up'),
      cell: (row) => <time dateTime={row.signed_up_at}>{day(row.signed_up_at)}</time>,
    },
    {
      id: 'last_active',
      header: t('admin.members.column_last_active'),
      cell: (row) =>
        row.last_active_at ? (
          <time dateTime={row.last_active_at}>{day(row.last_active_at)}</time>
        ) : (
          '—'
        ),
    },
    {
      id: 'onboarding',
      header: t('admin.members.column_onboarding'),
      cell: (row) => t('admin.members.onboarding_step', { step: row.onboarding_step }),
    },
    {
      id: 'flags',
      header: t('admin.members.column_flags'),
      cell: (row) => (
        <span className="flex flex-wrap gap-1">
          {row.restrictions.map((kind) => (
            <StatusBadge key={kind} tone="warning">
              {t(`admin.members.restriction_${kind}`)}
            </StatusBadge>
          ))}
          {row.open_reports ? (
            <StatusBadge tone="info">{t('admin.members.open_reports')}</StatusBadge>
          ) : null}
        </span>
      ),
    },
  ];

  const rows = query.data?.items ?? [];
  const page = query.data;
  const canRevoke = holds('sessions.revoke');
  const canExport = holds('users.export');
  const selectable = canRevoke || canExport;

  return (
    <>
      <PageHeader
        title={t('admin.members.title')}
        description={t('admin.members.description')}
        crumbs={[{ label: t('admin.nav.group_members') }, { label: t('admin.members.title') }]}
      />
      <>
        <div className="mb-4 flex flex-wrap items-end gap-x-6 gap-y-3">
          <Field label={t('admin.members.order')}>
            {(control) => (
              <Select
                {...control}
                value={search.order ?? 'desc'}
                frameClassName="w-48"
                data-testid="members.order"
                onChange={(event) => {
                  const { order: _order, ...rest } = search;
                  const order = event.target.value;
                  update(
                    Object.hasOwn(MEMBER_ORDERS, order)
                      ? { ...rest, order: order as MemberOrder }
                      : rest,
                  );
                }}
              >
                <option value="desc">{t('admin.members.order_newest')}</option>
                <option value="asc">{t('admin.members.order_oldest')}</option>
                <option value="active_desc">{t('admin.members.order_active_desc')}</option>
                <option value="active_asc">{t('admin.members.order_active_asc')}</option>
                <option value="nickname_asc">{t('admin.members.order_nickname_asc')}</option>
                <option value="nickname_desc">{t('admin.members.order_nickname_desc')}</option>
              </Select>
            )}
          </Field>
          <Field label={t('admin.members.page_size')}>
            {(control) => (
              <Select
                {...control}
                value={String(search.limit ?? DEFAULT_PAGE_SIZE)}
                frameClassName="w-32"
                data-testid="members.page-size"
                onChange={(event) => {
                  const { limit: _limit, ...rest } = search;
                  const size = Number(event.target.value);
                  update(size === DEFAULT_PAGE_SIZE ? rest : { ...rest, limit: size as 25 | 100 });
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <label className="flex items-center gap-1 text-body-sm">
            <Checkbox
              checked={blur}
              onChange={(event) => {
                setBlur(event.target.checked);
                try {
                  localStorage.setItem(BLUR_PHOTOS_KEY, String(event.target.checked));
                } catch {
                  // Private browsing: the choice lasts for this page only.
                }
              }}
              data-testid="members.blur"
            />
            {t('admin.members.blur_photos')}
          </label>
          <Button
            variant="ghost"
            size="compact"
            data-testid="members.refresh"
            onClick={() => {
              setCursor(undefined);
              void query.refetch();
            }}
          >
            {t('admin.members.refresh')}
          </Button>
        </div>
        {/* The URL's search, never the remembered contact identifier (P-0693, GAP-MOD05-18). */}
        <div className="mb-2">
          <SavedViews
            search={search}
            online={online}
            onApply={(next) => {
              setContactQuery(undefined);
              update(next);
            }}
          />
        </div>
        <FilterBar
          className="mb-4"
          label={t('admin.members.filters_label')}
          search={{
            value: searched.q ?? '',
            onChange: (value) => {
              const { q: _q, ...rest } = search;
              const contact = value !== '' && isContactIdentifier(value);
              setContactQuery(contact ? value : undefined);
              update(value && !contact ? { ...rest, q: value } : rest);
            },
            label: t('admin.members.search_label'),
            placeholder: t('admin.members.search_placeholder'),
            isExactIdentifier,
          }}
          chips={chips}
          onRemoveChip={(id) => update(withoutFilter(search, id as keyof MemberSearch))}
          onClearAll={() => {
            setContactQuery(undefined);
            update(pagingOnly(search));
          }}
          moreFilters={{
            title: t('admin.members.more_filters'),
            content: (
              <MemberFilterForm
                search={search}
                onApply={(next) =>
                  update({ ...pagingOnly(search), ...(search.q ? { q: search.q } : {}), ...next })
                }
              />
            ),
          }}
          labels={filterBarLabels()}
        />
        {selectable ? (
          <MemberBulkActions
            selected={[...selected]}
            canRevoke={canRevoke}
            canExport={canExport}
            offline={!online}
            onDone={() => setSelected(new Set())}
          />
        ) : null}
        {query.isPending ? (
          <Loading />
        ) : query.isError ? (
          <LoadFailed
            title={t('admin.members.load_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : rows.length === 0 ? (
          <div data-testid="members.empty">
            <EmptyState title={t('admin.members.empty')} body={t('admin.members.empty_hint')} />
            {chips.length > 0 || searched.q ? (
              <Button
                variant="secondary"
                size="compact"
                onClick={() => {
                  setContactQuery(undefined);
                  update(pagingOnly(search));
                }}
              >
                {t('admin.members.clear_filters')}
              </Button>
            ) : null}
          </div>
        ) : (
          <DataTable
            caption={t('admin.members.caption')}
            columns={columns}
            rows={rows}
            getRowId={(row) => row.id}
            getRowLabel={(row) =>
              `${row.nickname ?? t('admin.members.no_nickname')} (…${lastEight(row.id)})`
            }
            {...(selectable
              ? {
                  selectedIds: selected,
                  onSelectedIdsChange: (ids: Set<string>) => setSelected(ids),
                }
              : {})}
            labels={dataTableLabels<MemberRow>(search.limit ?? DEFAULT_PAGE_SIZE)}
            onOpenRow={(row, { newTab }) => {
              if (row.erased_at) return;
              if (newTab) {
                window.open(`/members/${row.id}`, '_blank', 'noopener');
                return;
              }
              void navigate({ to: '/members/$memberId', params: { memberId: row.id } });
            }}
            data-testid="members.table"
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
    </>
  );
}

/** The filters beyond the search, chosen in one go and applied together. */
function MemberFilterForm({
  search,
  onApply,
}: {
  search: MemberSearch;
  onApply: (next: MemberSearch) => void;
}) {
  const [draft, setDraft] = useState<MemberSearch>(() => {
    const { q: _q, order: _o, limit: _l, ...rest } = search;
    return rest;
  });
  const toggle = (key: MultiFilter, value: string, on: boolean) =>
    setDraft((current) => {
      const now = new Set<string>((current[key] as string[] | undefined) ?? []);
      if (on) now.add(value);
      else now.delete(value);
      const allowed = MULTI_FILTERS[key] as readonly string[];
      const values = allowed.filter((option) => now.has(option));
      const next = { ...current } as Record<string, unknown>;
      if (values.length > 0) next[key] = values;
      else delete next[key];
      return next as MemberSearch;
    });
  const set = (key: keyof MemberSearch, value: string) =>
    setDraft((current) => {
      const next = { ...current } as Record<string, unknown>;
      if (value === '') delete next[key];
      else next[key] = key === 'onboarding_step' ? Number(value) : value;
      return next as MemberSearch;
    });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onApply(memberSearch(draft as Record<string, unknown>));
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" data-testid="members.filter-form">
      {(Object.keys(MULTI_FILTERS) as MultiFilter[]).map((key) => (
        <fieldset key={key}>
          <legend className="text-body-sm font-bold">{t(FILTER_LABEL[key])}</legend>
          <div className="flex flex-wrap gap-x-4">
            {(MULTI_FILTERS[key] as readonly string[]).map((value) => (
              <label key={value} className="flex items-center gap-1 text-body-sm">
                <Checkbox
                  checked={((draft[key] as string[] | undefined) ?? []).includes(value)}
                  onChange={(event) => toggle(key, value, event.target.checked)}
                  data-testid={`members.filter-${key}-${value}`}
                />
                {t(`admin.members.${key}_${value}` as MessageKey)}
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      {YES_NO_FILTERS.map((key) => (
        <Field key={key} label={t(FILTER_LABEL[key])}>
          {(control) => (
            <Select
              {...control}
              value={draft[key] ?? ''}
              frameClassName="w-48"
              onChange={(event) => set(key, event.target.value)}
              data-testid={`members.filter-${key}`}
            >
              <option value="">{t('admin.members.any')}</option>
              <option value="true">{t('admin.members.yes')}</option>
              <option value="false">{t('admin.members.no')}</option>
            </Select>
          )}
        </Field>
      ))}
      <div className="flex flex-wrap gap-4">
        <Field label={t(FILTER_LABEL.country)}>
          {(control) => (
            <TextInput
              {...control}
              value={draft.country ?? ''}
              maxLength={2}
              className="w-24 uppercase"
              onChange={(event) => set('country', event.target.value.toUpperCase())}
              data-testid="members.filter-country"
            />
          )}
        </Field>
        <Field label={t(FILTER_LABEL.city)}>
          {(control) => (
            <TextInput
              {...control}
              value={draft.city ?? ''}
              maxLength={120}
              onChange={(event) => set('city', event.target.value)}
              data-testid="members.filter-city"
            />
          )}
        </Field>
        <Field label={t(FILTER_LABEL.onboarding_step)}>
          {(control) => (
            <Select
              {...control}
              value={draft.onboarding_step ? String(draft.onboarding_step) : ''}
              frameClassName="w-32"
              onChange={(event) => set('onboarding_step', event.target.value)}
              data-testid="members.filter-onboarding_step"
            >
              <option value="">{t('admin.members.any')}</option>
              {Array.from({ length: 10 }, (_, index) => index + 1).map((step) => (
                <option key={step} value={step}>
                  {step}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <div className="flex flex-wrap gap-4">
        {DATE_FILTERS.map((key) => (
          <Field key={key} label={t(FILTER_LABEL[key])}>
            {(control) => (
              <TextInput
                {...control}
                type="date"
                value={draft[key] ?? ''}
                onChange={(event) => set(key, event.target.value)}
                data-testid={`members.filter-${key}`}
              />
            )}
          </Field>
        ))}
      </div>
      <div className="flex justify-end">
        <Button type="submit" data-testid="members.filter-apply">
          {t('admin.members.apply_filters')}
        </Button>
      </div>
    </form>
  );
}
