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
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  CONTENT_STATUSES,
  HELP_AUDIENCES,
  HELP_LOCALES,
  helpSearch,
  helpfulPercent,
  type HelpArticleSummary,
  type HelpSearch,
} from '../lib/help';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { PageHeader } from '../shell/page-header';
import {
  audienceLabel,
  contentStatusLabel,
  contentStatusTone,
  localeLabel,
} from '../support/help-ui';
import { helpArticlesQuery, helpCategoriesQuery } from '../support/help-queries';
import { supportCrumbs } from '../support/support-ui';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/help` (MOD-14-ADM, P-0743; MOD-14-API-04): every article row, one per
// locale, most recently changed first, filtered by status, category, locale and (P-1201, TRX-975)
// audience (URL parameters), each with its views and "Was this helpful?" answers, and how many of the
// No answers were followed by a support chat from the article (P-1208, GAP-MOD14-63). Needs
// help.manage.

export const Route = createFileRoute('/support/help/')({
  validateSearch: helpSearch,
  component: HelpArticles,
});

/** 50 a page (the API's page). */
const PAGE_SIZE = 50;

function HelpArticles() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...helpArticlesQuery(search, cursor),
    placeholderData: keepPreviousData,
  });
  const categories = useQuery(helpCategoriesQuery);
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = <K extends keyof HelpSearch>(key: K, value: string) => {
    const next = { ...search };
    if (value === '') delete next[key];
    else next[key] = value as HelpSearch[K];
    setCursors([]);
    void navigate({ search: helpSearch(next as Record<string, unknown>), replace: true });
  };

  const columns: DataTableColumn<HelpArticleSummary>[] = [
    {
      id: 'article',
      header: t('admin.help.column_article'),
      priority: true,
      cell: (article) => (
        <span>
          <span className="font-bold" data-testid="help.row_title">
            {article.title}
          </span>
          <span className="block text-caption text-fg-2">
            <span className="font-mono">{article.slug}</span> · {article.category_key}
            {article.is_popular ? ` · ${t('admin.help.popular')}` : ''}
          </span>
        </span>
      ),
    },
    {
      id: 'locale',
      header: t('admin.help.column_locale'),
      cell: (article) => localeLabel(article.locale),
    },
    {
      id: 'audience',
      header: t('admin.help.audience'),
      cell: (article) => (
        <span data-testid="help.row_audience">
          <StatusBadge tone={article.audience === 'staff' ? 'info' : 'neutral'}>
            {audienceLabel(article.audience)}
          </StatusBadge>
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.help.column_status'),
      cell: (article) => (
        <span className="inline-flex flex-col items-start gap-1">
          <StatusBadge tone={contentStatusTone(article.status)}>
            {contentStatusLabel(article.status)}
          </StatusBadge>
          {article.live_revision_id && article.status !== 'published' ? (
            <span className="text-caption text-fg-2" data-testid="help.live_note">
              {t('admin.help.live_while_editing')}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'helpful',
      header: t('admin.help.column_helpful'),
      cell: (article) => {
        const percent = helpfulPercent(article.helpful_yes, article.helpful_no);
        return (
          <span data-testid="help.helpful">
            {percent === null
              ? t('admin.help.no_answers')
              : t('admin.help.helpful_value', {
                  percent,
                  yes: article.helpful_yes,
                  no: article.helpful_no,
                })}
          </span>
        );
      },
    },
    {
      id: 'no_then_chat',
      header: t('admin.help.column_no_then_chat'),
      cell: (article) => (
        <span data-testid="help.no_then_chat">
          {t('admin.help.no_then_chat_value', {
            count: article.helpful_no_then_chat,
            no: article.helpful_no,
          })}
        </span>
      ),
    },
    {
      id: 'views',
      header: t('admin.help.column_views'),
      cell: (article) => article.view_count.toLocaleString('en'),
    },
    {
      id: 'updated',
      header: t('admin.help.column_updated'),
      cell: (article) => formatDayTime(article.updated_at),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.help.title')}
        description={t('admin.help.description')}
        crumbs={supportCrumbs({ label: t('admin.help.title') })}
        actions={
          <span className="flex flex-wrap gap-2">
            <Button asChild variant="secondary">
              <Link to="/support/help/categories" data-testid="help.categories_link">
                {t('admin.help.categories')}
              </Link>
            </Button>
            <Button asChild>
              <Link to="/support/help/articles/new" data-testid="help.new">
                {t('admin.help.new_article')}
              </Link>
            </Button>
          </span>
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.help.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-44"
            data-testid="help.status"
            onChange={(event) => setFilter('status', event.target.value)}
          >
            <option value="">{t('admin.help.any')}</option>
            {CONTENT_STATUSES.map((value) => (
              <option key={value} value={value}>
                {contentStatusLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.help.category')}
          <Select
            value={search.category ?? ''}
            frameClassName="w-52"
            data-testid="help.category"
            onChange={(event) => setFilter('category', event.target.value)}
          >
            <option value="">{t('admin.help.any')}</option>
            {(categories.data?.items ?? []).map((category) => (
              <option key={category.id} value={category.key}>
                {category.key}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.help.column_locale')}
          <Select
            value={search.locale ?? ''}
            frameClassName="w-36"
            data-testid="help.locale"
            onChange={(event) => setFilter('locale', event.target.value)}
          >
            <option value="">{t('admin.help.any')}</option>
            {HELP_LOCALES.map((value) => (
              <option key={value} value={value}>
                {localeLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.help.audience')}
          <Select
            value={search.audience ?? ''}
            frameClassName="w-36"
            data-testid="help.audience"
            onChange={(event) => setFilter('audience', event.target.value)}
          >
            <option value="">{t('admin.help.any')}</option>
            {HELP_AUDIENCES.map((value) => (
              <option key={value} value={value}>
                {audienceLabel(value)}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.help.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="help.empty">
          <EmptyState
            title={t(
              Object.keys(search).length > 0 ? 'admin.help.empty_filtered' : 'admin.help.empty',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.help.caption')}
          columns={columns}
          rows={rows}
          getRowId={(article) => article.id}
          getRowLabel={(article) => article.title}
          rowActions={(article) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/support/help/articles/$articleId"
                params={{ articleId: article.id }}
                aria-label={t('admin.help.open_label', { title: article.title })}
                data-testid="help.open"
              >
                {t('admin.help.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<HelpArticleSummary>(PAGE_SIZE)}
          data-testid="help.table"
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
