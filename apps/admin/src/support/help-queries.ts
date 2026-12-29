import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { HelpArticle, HelpLocale, HelpSearch } from '../lib/help';
import { call } from '../lib/problem';

// A27's help-centre reads (MOD-14-ADM, P-0743). Categories come whole; articles a page of 50 at a
// time, most recently changed first; an article as edited (not its live revision) with its ETag.

export const helpCategoriesQuery = queryOptions({
  queryKey: ['help', 'categories'],
  queryFn: () => call(api.GET('/admin/v1/help/categories')),
  retry: false,
});

export const helpArticlesQuery = (search: HelpSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['help', 'articles', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/help/articles', {
          params: { query: { ...search, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    retry: false,
  });

/** An article and its `ETag` (its version), which a change sends back as `If-Match`. */
export interface ArticleRead {
  article: HelpArticle;
  etag: string;
}

export const helpArticleQuery = (id: string) =>
  queryOptions({
    queryKey: ['help', 'article', id],
    queryFn: async (): Promise<ArticleRead> => {
      const pending = api.GET('/admin/v1/help/articles/{id}', { params: { path: { id } } });
      const article = await call(pending);
      const { response } = await pending;
      return { article, etag: response.headers.get('etag') ?? `"${article.version}"` };
    },
    retry: false,
  });

/**
 * The same slug in the other locales (decision (a), 21 Dec 2026): the API lists by category and
 * locale, not by slug, so the first page of each is searched. `more` says the slug may be further
 * down a long list.
 */
export const helpTranslationsQuery = (
  article: Pick<HelpArticle, 'slug' | 'category_key' | 'locale'>,
) =>
  queryOptions({
    queryKey: ['help', 'translations', article.category_key, article.slug, article.locale],
    queryFn: async () => {
      const others = (['en', 'pcm', 'fr'] as HelpLocale[]).filter((l) => l !== article.locale);
      return Promise.all(
        others.map(async (locale) => {
          const page = await call(
            api.GET('/admin/v1/help/articles', {
              params: { query: { category: article.category_key, locale } },
            }),
          );
          const found = page.items.find((item) => item.slug === article.slug);
          return { locale, found, more: !found && page.next_cursor !== null };
        }),
      );
    },
    retry: false,
  });

// P-1201 (TRX-975; coordinator, 28 Dec 2026, ruling 1): staff help, for every signed-in admin.
// The live staff articles, whole (a short list), and one with its steps and body, both from their
// live revision.

export const staffHelpArticlesQuery = queryOptions({
  queryKey: ['staff-help', 'articles'],
  queryFn: () => call(api.GET('/admin/v1/help/staff-articles')),
  retry: false,
});

export const staffHelpArticleQuery = (id: string) =>
  queryOptions({
    queryKey: ['staff-help', 'article', id],
    queryFn: () =>
      call(api.GET('/admin/v1/help/staff-articles/{id}', { params: { path: { id } } })),
    retry: false,
  });
