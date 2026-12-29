import { Button, DataTable, EmptyState, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import type { StaffHelpArticleSummary } from '../lib/help';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { PageHeader } from '../shell/page-header';
import { localeLabel } from '../support/help-ui';
import { staffHelpArticlesQuery } from '../support/help-queries';

// `/staff-help` (P-1201, TRX-975; TRX-108; UIU-035; coordinator, 28 Dec 2026, ruling 1): the help
// written for staff, which the top bar's Help link opens. Read only, for every signed-in admin: the
// live staff-audience articles, by category, then title. A27 (`/support/help`) writes them.

export const Route = createFileRoute('/staff-help/')({
  component: StaffHelp,
});

function StaffHelp() {
  const query = useQuery(staffHelpArticlesQuery);
  const rows = query.data?.items ?? [];

  const columns: DataTableColumn<StaffHelpArticleSummary>[] = [
    {
      id: 'article',
      header: t('admin.staff_help.column_article'),
      priority: true,
      cell: (article) => (
        <span>
          <span className="font-bold" data-testid="staff_help.row_title">
            {article.title}
          </span>
          {article.summary ? (
            <span className="block text-caption text-fg-2">{article.summary}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'language',
      header: t('admin.staff_help.column_language'),
      cell: (article) => localeLabel(article.locale),
    },
    {
      id: 'reviewed',
      header: t('admin.staff_help.column_reviewed'),
      cell: (article) => (article.last_reviewed_at ? formatDayTime(article.last_reviewed_at) : ''),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.staff_help.title')}
        description={t('admin.staff_help.description')}
        crumbs={[]}
      />
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.staff_help.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="staff_help.empty">
          <EmptyState title={t('admin.staff_help.empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.staff_help.caption')}
          columns={columns}
          rows={rows}
          getRowId={(article) => article.id}
          getRowLabel={(article) => article.title}
          rowActions={(article) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/staff-help/$articleId"
                params={{ articleId: article.id }}
                aria-label={t('admin.staff_help.open_label', { title: article.title })}
                data-testid="staff_help.open"
              >
                {t('admin.staff_help.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<StaffHelpArticleSummary>(Math.max(rows.length, 1))}
          data-testid="staff_help.table"
        />
      )}
    </>
  );
}
