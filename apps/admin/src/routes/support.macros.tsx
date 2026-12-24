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
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { macroLocales, macroSearch, type MacroSearch, type SupportMacro } from '../lib/macros';
import { PageHeader } from '../shell/page-header';
import { MacroEditor } from '../support/macro-editor';
import { macrosQuery } from '../support/macro-queries';
import { supportCrumbs } from '../support/support-ui';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/macros` (MOD-14-ADM, P-0742; MOD-14-API-04): the support macros by
// name (the safety ones are MOD-09's, never here), all or by state in the URL, and an editor beside
// the list for a new macro or a change (`?edit=new`, `?edit=<id>`). Needs macros.manage; every
// write is audited with its reason. Inserting a macro into a reply waits for GAP-MOD14-62 (P-0761).

export const Route = createFileRoute('/support/macros')({
  validateSearch: macroSearch,
  component: Macros,
});

function Macros() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { me, holds } = useHolds();
  const allowed = !me || holds('macros.manage');
  const query = useQuery({ ...macrosQuery(search.active), enabled: allowed });
  const rows = query.data?.items ?? [];
  const open = search.edit;
  const editing = open && open !== 'new' ? rows.find((macro) => macro.id === open) : undefined;

  const go = (next: MacroSearch) => void navigate({ search: next, replace: true });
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
      title={t('admin.macros.title')}
      description={t('admin.macros.description')}
      crumbs={supportCrumbs({ label: t('admin.macros.title') })}
      {...(allowed
        ? {
            actions: (
              <Button onClick={() => edit('new')} data-testid="macros.new">
                {t('admin.macros.new')}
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

  const columns: DataTableColumn<SupportMacro>[] = [
    {
      id: 'name',
      header: t('admin.macros.column_name'),
      priority: true,
      cell: (macro) => (
        <span>
          <span className="font-bold" data-testid="macros.row_name">
            {macro.name}
          </span>
          {macro.topic_key ? (
            <span className="block text-caption text-fg-2">{macro.topic_key}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'locales',
      header: t('admin.macros.column_locales'),
      cell: (macro) => <span className="font-mono">{macroLocales(macro).join(' · ')}</span>,
    },
    {
      id: 'state',
      header: t('admin.macros.column_state'),
      cell: (macro) => (
        <StatusBadge tone={macro.is_active ? 'success' : 'neutral'}>
          {t(macro.is_active ? 'admin.macros.active' : 'admin.macros.inactive')}
        </StatusBadge>
      ),
    },
    {
      id: 'updated',
      header: t('admin.macros.column_updated'),
      cell: (macro) => formatDayTime(macro.updated_at),
    },
  ];

  const missing = open !== undefined && open !== 'new' && query.isSuccess && !editing;

  return (
    <>
      {header}
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.macros.filter')}
          <Select
            value={search.active === undefined ? '' : String(search.active)}
            frameClassName="w-48"
            data-testid="macros.filter"
            onChange={(event) => setActive(event.target.value)}
          >
            <option value="">{t('admin.macros.filter_all')}</option>
            <option value="true">{t('admin.macros.active')}</option>
            <option value="false">{t('admin.macros.inactive')}</option>
          </Select>
        </label>
      </div>
      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div>
          {query.isPending ? (
            <Loading />
          ) : query.isError ? (
            <LoadFailed
              title={t('admin.macros.load_failed')}
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : rows.length === 0 ? (
            <div data-testid="macros.empty">
              <EmptyState
                title={t(
                  search.active === undefined
                    ? 'admin.macros.empty'
                    : 'admin.macros.empty_filtered',
                )}
              />
            </div>
          ) : (
            <DataTable
              caption={t('admin.macros.caption')}
              columns={columns}
              rows={rows}
              getRowId={(macro) => macro.id}
              getRowLabel={(macro) => macro.name}
              rowActions={(macro) => (
                <Button
                  variant="ghost"
                  size="compact"
                  aria-label={t('admin.macros.edit_label', { name: macro.name })}
                  onClick={() => edit(macro.id)}
                  data-testid="macros.edit"
                >
                  {t('admin.macros.edit')}
                </Button>
              )}
              labels={dataTableLabels<SupportMacro>(rows.length)}
              data-testid="macros.table"
            />
          )}
        </div>
        <div>
          {missing ? (
            <div data-testid="macros.missing">
              <Notice tone="error" title={t('admin.macros.not_found')} />
            </div>
          ) : open === 'new' || editing ? (
            <MacroEditor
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
