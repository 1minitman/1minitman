import { ABUSE_RULE_SURFACES, APP_LOCALES, RULE_ACTIONS, RULE_KINDS } from '@1minitman/contracts';
import {
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { isRuleFiltered, ruleSearch, type AbuseRule, type RuleSearch } from '../lib/abuse-rules';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { ruleActionLabel, ruleKindLabel } from '../safety/rule-labels';
import { ruleListQuery } from '../safety/rule-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A17 `/safety/rules` (MOD-09-ADM-04, P-0792; MOD-09 plan §4.3, rules 28–31): the
// abuse rules, by key (or by hits, or the latest change), with the filters in the URL. Each row
// shows its hits over 7 days and whether a change is waiting for approval. Reading needs
// cases.read (the shell refuses the route without it); a new rule, abuse_rules.manage.

export const Route = createFileRoute('/safety/rules/')({
  validateSearch: ruleSearch,
  component: Rules,
});

const PAGE_SIZE = 50;

function Rules() {
  const navigate = Route.useNavigate();
  // Read again through ruleSearch: the router keeps parameters the root route saw, so a stray or
  // bad one in the URL would otherwise reach the API.
  const search = ruleSearch(Route.useSearch());
  const { holds } = useHolds();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const query = useQuery({ ...ruleListQuery(search, cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof RuleSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: ruleSearch(next), replace: true });
  };

  const columns: DataTableColumn<AbuseRule>[] = [
    {
      id: 'key',
      header: t('admin.rules.column_key'),
      priority: true,
      cell: (item) => (
        <span>
          <span className="font-mono font-bold" data-testid="rules.key">
            {item.key}
          </span>
          <span className="block text-caption text-fg-2">{item.name}</span>
        </span>
      ),
    },
    {
      id: 'kind',
      header: t('admin.rules.column_kind'),
      cell: (item) => <span data-testid="rules.kind">{ruleKindLabel(item.kind)}</span>,
    },
    {
      id: 'action',
      header: t('admin.rules.column_action'),
      cell: (item) => <span data-testid="rules.action">{ruleActionLabel(item.action)}</span>,
    },
    {
      id: 'surfaces',
      header: t('admin.rules.surfaces'),
      cell: (item) => <span className="font-mono text-caption">{item.applies_to.join(', ')}</span>,
    },
    {
      id: 'state',
      header: t('admin.rules.column_state'),
      cell: (item) => (
        <span className="flex flex-wrap gap-1">
          <span data-testid="rules.active">
            <StatusBadge tone={item.is_active ? 'success' : 'neutral'}>
              {t(item.is_active ? 'admin.rules.active' : 'admin.rules.inactive')}
            </StatusBadge>
          </span>
          {item.pending_approval_id ? (
            <span data-testid="rules.pending">
              <StatusBadge tone="warning">{t('admin.rules.pending_badge')}</StatusBadge>
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'hits',
      header: t('admin.rules.column_hits'),
      cell: (item) => (
        <span className="font-mono" data-testid="rules.hits">
          {item.hits_7d}
        </span>
      ),
    },
    {
      id: 'version',
      header: t('admin.rules.column_version'),
      cell: (item) => <span className="font-mono">{item.version}</span>,
    },
  ];

  const filter = (
    key: keyof RuleSearch,
    label: string,
    values: readonly string[],
    name: (value: string) => string,
    width: string,
  ) => (
    <label className="inline-flex items-center gap-2 text-body-sm font-bold">
      {label}
      <Select
        value={search[key] === undefined ? '' : String(search[key])}
        frameClassName={width}
        data-testid={`rules.${key}_filter`}
        onChange={(event) => setFilter(key, event.target.value)}
      >
        <option value="">{t('admin.cases.any')}</option>
        {values.map((value) => (
          <option key={value} value={value}>
            {name(value)}
          </option>
        ))}
      </Select>
    </label>
  );

  return (
    <>
      <PageHeader
        title={t('admin.rules.title')}
        description={t('admin.rules.description')}
        crumbs={breadcrumbsFor('/safety/rules')}
        actions={
          holds('abuse_rules.manage') ? (
            <Button asChild size="compact">
              <Link to="/safety/rules/new" data-testid="rules.new">
                {t('admin.rules.new')}
              </Link>
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        {filter(
          'kind',
          t('admin.rules.column_kind'),
          RULE_KINDS,
          (v) => ruleKindLabel(v as never),
          'w-36',
        )}
        {filter(
          'action',
          t('admin.rules.column_action'),
          RULE_ACTIONS,
          (v) => ruleActionLabel(v as never),
          'w-48',
        )}
        {filter('surface', t('admin.rules.surface'), ABUSE_RULE_SURFACES, (v) => v, 'w-44')}
        {filter('locale', t('admin.rules.locale'), APP_LOCALES, (v) => v, 'w-24')}
        {filter(
          'active',
          t('admin.rules.column_state'),
          ['true', 'false'],
          (v) => t(v === 'true' ? 'admin.rules.active' : 'admin.rules.inactive'),
          'w-32',
        )}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.sort ?? ''}
            frameClassName="w-48"
            data-testid="rules.sort"
            onChange={(event) => setFilter('sort', event.target.value)}
          >
            <option value="">{t('admin.rules.sort_key')}</option>
            <option value="hits_7d:desc">{t('admin.rules.sort_hits')}</option>
            <option value="updated_at:desc">{t('admin.rules.sort_updated')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.rules.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="rules.empty">
          <EmptyState
            title={t(isRuleFiltered(search) ? 'admin.rules.empty_filtered' : 'admin.rules.empty')}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.rules.caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.key}
          rowActions={(item) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/safety/rules/$ruleId"
                params={{ ruleId: item.id }}
                data-testid="rules.open"
              >
                {t('admin.rules.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AbuseRule>(PAGE_SIZE)}
          data-testid="rules.table"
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
    </>
  );
}
