import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { PageHeader } from '../shell/page-header';
import { localeLabel } from '../support/help-ui';
import { staffHelpArticleQuery } from '../support/help-queries';

// `/staff-help/:id` (P-1201, TRX-975; UIU-035): one staff help article as published (its live
// revision), read only, for every signed-in admin. The steps are a numbered list and the body plain
// text with its line breaks kept: the console draws no Markdown (A27's editor shows the same text).
// A member article, a draft never published or an archived article is "not found".

export const Route = createFileRoute('/staff-help/$articleId')({
  component: StaffHelpArticlePage,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function StaffHelpArticlePage() {
  const { articleId } = Route.useParams();
  const valid = UUID.test(articleId);
  const query = useQuery({ ...staffHelpArticleQuery(articleId), enabled: valid });
  const crumbs = (label: string) => [
    { label: t('admin.staff_help.title'), to: '/staff-help' },
    { label },
  ];

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader
          title={t('admin.staff_help.article')}
          crumbs={crumbs(t('admin.staff_help.article'))}
        />
        <div data-testid="staff_help.not_found">
          <Notice tone="error" title={t('admin.staff_help.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader
          title={t('admin.staff_help.article')}
          crumbs={crumbs(t('admin.staff_help.article'))}
        />
        <LoadFailed
          title={t('admin.staff_help.article_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        <PageHeader
          title={t('admin.staff_help.article')}
          crumbs={crumbs(t('admin.staff_help.article'))}
        />
        <Loading />
      </>
    );
  }
  const article = query.data;
  const steps = article.steps.filter((step): step is string => typeof step === 'string');
  return (
    <>
      <PageHeader
        title={article.title}
        description={[
          localeLabel(article.locale),
          article.last_reviewed_at
            ? t('admin.staff_help.reviewed', { date: formatDayTime(article.last_reviewed_at) })
            : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        crumbs={crumbs(article.title)}
      />
      <article className="flex max-w-3xl flex-col gap-4" data-testid="staff_help.article">
        {article.summary ? (
          <p className="text-body font-bold" data-testid="staff_help.summary">
            {article.summary}
          </p>
        ) : null}
        {steps.length > 0 ? (
          <section aria-labelledby="staff-help-steps">
            <h2 id="staff-help-steps" className="mb-2 text-heading-sm font-bold">
              {t('admin.staff_help.steps')}
            </h2>
            <ol className="list-decimal space-y-1 pl-6" data-testid="staff_help.steps">
              {steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          </section>
        ) : null}
        {article.body_md ? (
          <div className="whitespace-pre-wrap" data-testid="staff_help.body">
            {article.body_md}
          </div>
        ) : null}
      </article>
    </>
  );
}
