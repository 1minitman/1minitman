import type { AppLocale } from '@1minitman/contracts';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { APP_LOCALES, type PendingCounts, type TranslationRow } from '../lib/translations';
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

/**
 * P-1273 (TRX-1047): what a publish would change per locale, so a first publish after an import,
 * with nothing reviewed, is offered too. Read again after each publish and review (`translations`).
 */
export const pendingQuery = queryOptions({
  queryKey: ['translations', 'pending'],
  queryFn: async (): Promise<PendingCounts> => call(api.GET('/admin/v1/i18n/pending')),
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
  const stepUp = useStepUp();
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
          // P-1015: the operation declares 403 `reauth_required` (A10); "Confirm it's you" is asked
          // for once, and the publish goes on. Closing the dialog stops it, and nothing more is sent.
          const result = await stepUp.run(
            () =>
              keyFor(`publish:${locale}`).run({ locale, reason }, (header) =>
                call(
                  api.POST('/admin/v1/i18n/publish', {
                    params: { header },
                    body: { locale, reason },
                  }),
                ),
              ),
            t('admin.step_up.action_publish_translations'),
          );
          outcome.published.push({ locale, changed: result.changed });
        } catch (error) {
          if (isStepUpCancelled(error)) throw error;
          outcome.failed.push({ locale, error });
        }
      }
      return outcome;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['translations'] }),
  });
};

// ---- One key (A25e, MOD-02-ADM-04b) ------------------------------------------------------------

/** Every locale's row of one key (`GET /i18n?key=`, the exact key, never a longer one). */
export const translationQuery = (key: string) =>
  queryOptions({
    queryKey: ['translations', 'key', key],
    queryFn: async (): Promise<TranslationRow[]> => {
      const page = await call(api.GET('/admin/v1/i18n', { params: { query: { key, limit: 25 } } }));
      return page.items;
    },
    retry: false,
  });

export interface TranslationSave {
  key: string;
  locale: AppLocale;
  value: string;
  reason: string;
  /**
   * Only when the row does not exist yet: English's description, length limit and ICU flag, so a
   * new translation keeps them (the API otherwise starts one as ICU with no limit). Never edited
   * here (GAP-MOD02-140).
   */
  copied?: { description: string | null; max_length: number | null; is_icu: boolean };
}

const settle = (queryClient: ReturnType<typeof useQueryClient>, key: string) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: ['translations', 'key', key] }),
    queryClient.invalidateQueries({ queryKey: ['translations', 'all'] }),
    queryClient.invalidateQueries({ queryKey: ['translations', 'pending'] }),
  ]);

/** `PUT /i18n/{key}/{locale}`: the row becomes a draft by this admin (rule 19). */
export const useSaveTranslation = () => {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: ({ key, locale, value, reason, copied }: TranslationSave) => {
      const body = { value, reason, ...copied };
      return stepUp.run(
        () =>
          keyFor(`save:${key}:${locale}`).run(body, (header) =>
            call(
              api.PUT('/admin/v1/i18n/{key}/{locale}', {
                params: { path: { key, locale }, header },
                body,
              }),
            ),
          ),
        t('admin.step_up.action_change_translation'),
      );
    },
    onSettled: (_data, _error, { key }) => settle(queryClient, key),
  });
};

/** `POST /i18n/{key}/{locale}/review`: never by the row's last editor (rule 19). */
export const useReviewTranslation = () => {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: ({ key, locale, reason }: { key: string; locale: AppLocale; reason: string }) =>
      stepUp.run(
        () =>
          keyFor(`review:${key}:${locale}`).run({ reason }, (header) =>
            call(
              api.POST('/admin/v1/i18n/{key}/{locale}/review', {
                params: { path: { key, locale }, header },
                body: { reason },
              }),
            ),
          ),
        t('admin.step_up.action_review_translation'),
      ),
    onSettled: (_data, _error, { key }) => settle(queryClient, key),
  });
};
