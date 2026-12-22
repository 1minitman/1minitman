import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import type { SafetyMacro } from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { safetyMacroSearch, type SafetyMacroSearch } from '../lib/safety-macros';
import { safetyMacrosQuery } from '../safety/case-queries';
import { SafetyMacroEditor } from '../safety/safety-macro-editor';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useValidSearch } from '../lib/route-search';

// `/safety/macros` (MOD-09-ADM, P-0790; MOD-09-API-09c): the safety macros A14's decide panel
// offers, all or by state in the URL, with an editor beside the list (`?edit=new`, `?edit=<id>`).
// Needs macros.manage (the list itself is read under cases.read); every write is audited with its
// reason. Support macros are A27's (`/support/macros`), never here.

export const Route = createFileRoute('/safety/macros')({
  validateSearch: safetyMacroSearch,
  component: SafetyMacros,
});

function SafetyMacros() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { me, holds } = useHolds();
  const allowed = !me || holds('macros.manage');
  const query = useQuery({ ...safetyMacrosQuery(search.active), enabled: allowed });
  const rows = query.data?.items ?? [];
  const open = search.edit;
  const editing = open && open !== 'new' ? rows.find((macro) => macro.id === open) : undefined;

  const go = (next: SafetyMacroSearch) => void navigate({ search: next, replace: true });
  const edit = (id: string | undefined) => {
    const next = { ...search };
    if (id === undefined) delete next.edit;
    else next.edit = id;
    go(next);
  };
  const setActive = (value: string) => {
    const next = { ...search };
    if (value === 'true' || value === 'false') next.active = value === 'true';
    else delete next.active;
    go(next);
  };

  const header = (
    <PageHeader
      title={t('admin.safety_macros.title')}
      description={t('admin.safety_macros.description')}
      crumbs={breadcrumbsFor('/safety/macros')}
      {...(allowed
        ? {
            actions: (
              <Button onClick={() => edit('new')} data-testid="safety_macros.new">
                {t('admin.safety_macros.new')}
              </Button>
            ),
          }
        : {})}
    />
  );

  if (!allowed) {
    return (
      <>
        {header}
        <Notice tone="error" title={t('error.permission')} />
      </>
    );
  }

  const columns: DataTableColumn<SafetyMacro>[] = [
    {
      id: 'name',
      header: t('admin.safety_macros.column_name'),
      priority: true,
      cell: (macro) => (
        <span className="font-bold" data-testid="safety_macros.row_name">
          {macro.name}
        </span>
      ),
    },
    {
      id: 'decision',
      header: t('admin.safety_macros.column_decision'),
      cell: (macro) => (
        <span>
          {macro.decision ? t(`admin.case_decide.decision_${macro.decision}` as MessageKey) : '—'}
          <span className="block font-mono text-caption text-fg-2">{macro.reason_code}</span>
        </span>
      ),
    },
    {
      id: 'kinds',
      header: t('admin.safety_macros.column_kinds'),
      cell: (macro) =>
        macro.case_kinds.length === 0
          ? t('admin.safety_macros.all_kinds')
          : macro.case_kinds.map((kind) => t(`admin.cases.kind_${kind}` as MessageKey)).join(', '),
    },
    {
      id: 'state',
      header: t('admin.safety_macros.column_state'),
      cell: (macro) => (
        <StatusBadge tone={macro.is_active ? 'success' : 'neutral'}>
          {t(macro.is_active ? 'admin.safety_macros.active' : 'admin.safety_macros.inactive')}
        </StatusBadge>
      ),
    },
    {
      id: 'updated',
      header: t('admin.safety_macros.column_updated'),
      cell: (macro) => formatDayTime(macro.updated_at),
    },
  ];

  const missing = open !== undefined && open !== 'new' && query.isSuccess && !editing;

  return (
    <>
      {header}
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.safety_macros.filter')}
          <Select
            value={search.active === undefined ? '' : String(search.active)}
            frameClassName="w-48"
            data-testid="safety_macros.filter"
            onChange={(event) => setActive(event.target.value)}
          >
            <option value="">{t('admin.safety_macros.filter_all')}</option>
            <option value="true">{t('admin.safety_macros.active')}</option>
            <option value="false">{t('admin.safety_macros.inactive')}</option>
          </Select>
        </label>
      </div>
      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div>
          {query.isPending ? (
            <Loading />
          ) : query.isError ? (
            <LoadFailed
              title={t('admin.safety_macros.load_failed')}
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : rows.length === 0 ? (
            <div data-testid="safety_macros.empty">
              <EmptyState
                title={t(
                  search.active === undefined
                    ? 'admin.safety_macros.empty'
                    : 'admin.safety_macros.empty_filtered',
                )}
              />
            </div>
          ) : (
            <DataTable
              caption={t('admin.safety_macros.caption')}
              columns={columns}
              rows={rows}
              getRowId={(macro) => macro.id}
              getRowLabel={(macro) => macro.name}
              rowActions={(macro) => (
                <Button
                  variant="ghost"
                  size="compact"
                  aria-label={t('admin.safety_macros.edit_label', { name: macro.name })}
                  onClick={() => edit(macro.id)}
                  data-testid="safety_macros.edit"
                >
                  {t('admin.safety_macros.edit')}
                </Button>
              )}
              labels={dataTableLabels<SafetyMacro>(rows.length)}
              data-testid="safety_macros.table"
            />
          )}
        </div>
        <div>
          {missing ? (
            <div data-testid="safety_macros.missing">
              <Notice tone="error" title={t('admin.safety_macros.not_found')} />
            </div>
          ) : open === 'new' || editing ? (
            <SafetyMacroEditor
              // A fresh read of the macro starts the form again from it.
              key={editing ? `${editing.id}:${editing.updated_at}` : 'new'}
              macro={editing}
              onSaved={async (saved) => {
                await query.refetch();
                edit(saved.id);
              }}
              onDeleted={async () => {
                edit(undefined);
                await query.refetch();
              }}
              onClose={() => edit(undefined)}
              onReload={async () => {
                await query.refetch();
              }}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}
