import type { AppLocale } from '@1minitman/contracts';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { APP_LOCALES, type TranslationRow } from '../lib/translations';
import { createKeyedActions } from '../platform/config-queries';

// The `/admin/v1/i18n` reads and the publish for A25d (MOD-02-ADM-04a). Every call needs
// `i18n.manage`; a publish carries a reason and no approval.

/** Pages of 100 rows, as many as a locale has (a few thousand keys: GAP-MOD02-124). */
const PAGE = 100;
const MAX_PAGES = 200;

const localeRows = (locale: AppLocale) =>
  collectPages(
    (cursor) =>
      call(
        api.GET('/admin/v1/i18n', {
          params: { query: { locale, limit: PAGE, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    MAX_PAGES,
  );

/** Every row of every locale, the three locales read side by side (GAP-MOD02-124). */
export const translationsQuery = queryOptions({
  queryKey: ['translations', 'all'],
  queryFn: async (): Promise<TranslationRow[]> =>
    (await Promise.all(APP_LOCALES.map(localeRows))).flat(),
  retry: false,
});

export interface PublishResult {
  locale: AppLocale;
  changed: number;
}

export interface PublishOutcome {
  published: PublishResult[];
  /** The first locale refused, with why; the locales after it are still tried. */
  failed: { locale: AppLocale; error: unknown }[];
}

/**
 * Publishes each locale with something reviewed, one `POST /i18n/publish` each with the one
 * reason (GAP-MOD02-128). One idempotency key per locale, kept while a try got no answer.
 */
export const usePublish = () => {
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: async ({
      locales,
      reason,
    }: {
      locales: readonly AppLocale[];
      reason: string;
    }): Promise<PublishOutcome> => {
      const outcome: PublishOutcome = { published: [], failed: [] };
      for (const locale of locales) {
        try {
          const result = await keyFor(`publish:${locale}`).run({ locale, reason }, (header) =>
            call(
              api.POST('/admin/v1/i18n/publish', {
                params: { header },
                body: { locale, reason },
              }),
            ),
          );
          outcome.published.push({ locale, changed: result.changed });
        } catch (error) {
          outcome.failed.push({ locale, error });
        }
      }
      return outcome;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['translations'] }),
  });
};
