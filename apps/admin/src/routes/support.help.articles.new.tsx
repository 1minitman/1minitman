import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { HELP_LOCALES, type HelpLocale } from '../lib/help';
import { t } from '../lib/i18n';
import { PageHeader } from '../shell/page-header';
import { ArticleEditor } from '../support/article-editor';
import { helpCategoriesQuery } from '../support/help-queries';
import { supportCrumbs } from '../support/support-ui';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/help/articles/new` (MOD-14-ADM, P-0743): a new draft in one locale. "Add
// a translation" opens it with the slug, category and locale of the language to add (decision (a),
// 21 Dec 2026: each locale is its own row of the same slug).

interface NewSearch {
  slug?: string;
  category?: string;
  locale?: HelpLocale;
}

export const Route = createFileRoute('/support/help/articles/new')({
  validateSearch: (raw: Record<string, unknown>): NewSearch => ({
    ...(typeof raw.slug === 'string' && raw.slug.length <= 80 ? { slug: raw.slug } : {}),
    ...(typeof raw.category === 'string' && raw.category.length <= 40
      ? { category: raw.category }
      : {}),
    ...(HELP_LOCALES.includes(raw.locale as HelpLocale)
      ? { locale: raw.locale as HelpLocale }
      : {}),
  }),
  component: NewArticle,
});

function NewArticle() {
  const search = useValidSearch(Route);
  const navigate = useNavigate();
  const categories = useQuery(helpCategoriesQuery);
  const title = t(search.slug ? 'admin.help.new_translation' : 'admin.help.new_article');

  return (
    <>
      <PageHeader
        title={title}
        crumbs={supportCrumbs(
          { label: t('admin.help.title'), to: '/support/help' },
          { label: title },
        )}
      />
      {categories.isPending ? (
        <Loading />
      ) : categories.isError ? (
        <LoadFailed
          title={t('admin.help.categories_failed')}
          error={categories.error}
          onRetry={() => void categories.refetch()}
        />
      ) : (
        <ArticleEditor
          article={undefined}
          start={{
            ...(search.slug ? { slug: search.slug } : {}),
            ...(search.category ? { category: search.category } : {}),
            ...(search.locale ? { locale: search.locale } : {}),
          }}
          categories={categories.data.items}
          onSaved={(saved) =>
            navigate({ to: '/support/help/articles/$articleId', params: { articleId: saved.id } })
          }
        />
      )}
    </>
  );
}
