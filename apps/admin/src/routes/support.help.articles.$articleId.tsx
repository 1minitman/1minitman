import {
  Button,
  ConfirmDialog,
  Field,
  Notice,
  StatusBadge,
  TextArea,
  useToast,
} from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  articleActions,
  helpfulPercent,
  type ActionState,
  type HelpAction,
  type HelpArticle,
} from '../lib/help';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { PageHeader } from '../shell/page-header';
import { ArticleEditor } from '../support/article-editor';
import {
  helpArticleQuery,
  helpCategoriesQuery,
  helpTranslationsQuery,
} from '../support/help-queries';
import {
  actionLabel,
  contentStatusLabel,
  contentStatusTone,
  localeLabel,
} from '../support/help-ui';
import { supportCrumbs } from '../support/support-ui';

// Admin spec A27 `/support/help/articles/:id` (MOD-14-ADM, P-0743; MOD-14 plan rule 2): one
// locale's article as edited, its editor, the workflow (submit, native review for pcm and fr,
// approve under content.review, or content.review_safety in the safety category, publish, archive),
// each with a reason and an Idempotency-Key, and the same slug in the other locales. The last editor
// cannot approve or publish: the page says so; the API refuses it anyway (403).

export const Route = createFileRoute('/support/help/articles/$articleId')({
  component: ArticlePage,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ArticlePage() {
  const { articleId } = Route.useParams();
  const valid = UUID.test(articleId);
  const query = useQuery({ ...helpArticleQuery(articleId), enabled: valid });
  const categories = useQuery(helpCategoriesQuery);
  const crumbs = (label: string) =>
    supportCrumbs({ label: t('admin.help.title'), to: '/support/help' }, { label });

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={t('admin.help.article')} crumbs={crumbs(t('admin.help.article'))} />
        <div data-testid="help.not_found">
          <Notice tone="error" title={t('admin.help.article_not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={t('admin.help.article')} crumbs={crumbs(t('admin.help.article'))} />
        <LoadFailed
          title={t('admin.help.article_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending || categories.isPending) {
    return (
      <>
        <PageHeader title={t('admin.help.article')} crumbs={crumbs(t('admin.help.article'))} />
        <Loading />
      </>
    );
  }
  const { article, etag } = query.data;
  return (
    <>
      <PageHeader
        title={article.title}
        description={`${article.slug} · ${localeLabel(article.locale)} · ${article.category_key}`}
        crumbs={crumbs(article.title)}
      />
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <ArticleEditor
          // A fresh read (after a change or "Load the latest") starts the form from it.
          key={etag}
          article={article}
          etag={etag}
          categories={categories.data?.items ?? []}
          onSaved={async () => {
            await query.refetch();
          }}
          onReload={async () => {
            await query.refetch();
          }}
        />
        <aside className="flex flex-col gap-4">
          <Facts article={article} />
          <Workflow article={article} onDone={() => query.refetch()} />
          <Translations article={article} />
        </aside>
      </div>
    </>
  );
}

function Facts({ article }: { article: HelpArticle }) {
  const percent = helpfulPercent(article.helpful_yes, article.helpful_no);
  return (
    <section
      aria-labelledby="help-facts"
      className="rounded-md border border-border p-4 text-body-sm"
      data-testid="help.facts"
    >
      <h2 id="help-facts" className="mb-2 text-heading-sm font-bold">
        {t('admin.help.facts')}
      </h2>
      <p className="mb-2">
        <StatusBadge tone={contentStatusTone(article.status)}>
          {contentStatusLabel(article.status)}
        </StatusBadge>{' '}
        {t('admin.help.version', { version: article.version })}
      </p>
      {article.live_revision_id && article.status !== 'published' ? (
        <p className="mb-2" data-testid="help.live_note">
          {t('admin.help.live_while_editing')}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-fg-2">{t('admin.help.column_views')}</dt>
        <dd>{article.view_count.toLocaleString('en')}</dd>
        <dt className="text-fg-2">{t('admin.help.column_helpful')}</dt>
        <dd data-testid="help.helpful">
          {percent === null
            ? t('admin.help.no_answers')
            : t('admin.help.helpful_value', {
                percent,
                yes: article.helpful_yes,
                no: article.helpful_no,
              })}
        </dd>
        <dt className="text-fg-2">{t('admin.help.column_no_then_chat')}</dt>
        <dd data-testid="help.no_then_chat">
          {t('admin.help.no_then_chat_value', {
            count: article.helpful_no_then_chat,
            no: article.helpful_no,
          })}
        </dd>
        <dt className="text-fg-2">{t('admin.help.last_reviewed')}</dt>
        <dd>{article.last_reviewed_at ? formatDayTime(article.last_reviewed_at) : '—'}</dd>
        {article.locale !== 'en' ? (
          <>
            <dt className="text-fg-2">{t('admin.help.native_review')}</dt>
            <dd data-testid="help.native_state">
              {article.native_reviewed_at
                ? formatDayTime(article.native_reviewed_at)
                : t('admin.help.native_pending')}
            </dd>
          </>
        ) : null}
      </dl>
      <p className="mt-2 text-caption text-fg-2">{t('admin.help.no_then_chat_note')}</p>
    </section>
  );
}

const BLOCK_MESSAGE = {
  last_editor: 'admin.help.blocked_last_editor',
  needs_native_review: 'admin.help.blocked_native_review',
} as const;

function Workflow({ article, onDone }: { article: HelpArticle; onDone: () => Promise<unknown> }) {
  const { me, holds } = useHolds();
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const [reasonShown, setReasonShown] = useState(false);
  const [busy, setBusy] = useState<HelpAction | undefined>();
  const [confirming, setConfirming] = useState<ActionState | undefined>();
  // One key per press: a retry of the same press repeats it, a new press is a new action.
  const [keys] = useState(() => new Map<HelpAction, ReturnType<typeof createActionKey>>());
  const actions = articleActions(article, me?.admin.id).filter((action) =>
    holds(action.permission),
  );
  const reasonOk = reason.trim().length >= 5;

  const press = (action: ActionState) => {
    if (!reasonOk) {
      setReasonShown(true);
      return;
    }
    if (action.action === 'archive' || action.action === 'publish') setConfirming(action);
    else void run(action);
  };

  const run = async (action: ActionState) => {
    const body = { reason: reason.trim() };
    if (!keys.has(action.action)) keys.set(action.action, createActionKey());
    const key = keys.get(action.action)!;
    setBusy(action.action);
    try {
      await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(
              api.POST(
                `/admin/v1/help/articles/{id}/${action.action}` as never,
                {
                  params: { path: { id: article.id }, header },
                  body,
                } as never,
              ),
            ),
          ),
        actionLabel(action.action),
      );
      keys.delete(action.action);
      setReason('');
      setReasonShown(false);
      toast.show({ tone: 'success', message: t('admin.help.action_done') });
      await queryClient.invalidateQueries({ queryKey: ['help', 'articles'] });
      await onDone();
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        toast.show({
          tone: 'error',
          message:
            problem.reason === 'illegal_state'
              ? t('admin.help.refused_state')
              : problem.reason === 'permission'
                ? t('admin.help.refused_permission')
                : problemMessage(problem),
        });
        if (problem.reason === 'illegal_state') await onDone();
      }
    } finally {
      setBusy(undefined);
      setConfirming(undefined);
    }
  };

  return (
    <section
      aria-labelledby="help-workflow"
      className="rounded-md border border-border p-4"
      data-testid="help.workflow"
    >
      <h2 id="help-workflow" className="mb-2 text-heading-sm font-bold">
        {t('admin.help.workflow')}
      </h2>
      {actions.length === 0 ? (
        <p className="text-body-sm text-fg-2" data-testid="help.no_actions">
          {t('admin.help.no_actions')}
        </p>
      ) : (
        <>
          <Field
            label={t('admin.help.reason')}
            required
            hint={t('admin.help.reason_hint')}
            error={reasonShown && !reasonOk ? t('admin.help.error_reason') : undefined}
          >
            {(control) => (
              <TextArea
                {...control}
                value={reason}
                maxLength={2000}
                rows={2}
                onChange={(event) => setReason(event.target.value)}
                data-testid="help.workflow_reason"
              />
            )}
          </Field>
          <ul className="mt-3 flex flex-col gap-2">
            {actions.map((action) => (
              <li key={action.action}>
                <Button
                  variant={action.action === 'archive' ? 'destructive-outline' : 'secondary'}
                  size="compact"
                  disabled={busy !== undefined || action.blocked !== undefined}
                  loading={busy === action.action}
                  onClick={() => press(action)}
                  data-testid={`help.action_${action.action}`}
                >
                  {actionLabel(action.action)}
                </Button>
                {action.blocked ? (
                  <p
                    className="mt-1 text-caption text-fg-2"
                    data-testid={`help.blocked_${action.action}`}
                  >
                    {t(BLOCK_MESSAGE[action.blocked])}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
      <ConfirmDialog
        open={confirming !== undefined}
        onOpenChange={(next) => {
          if (!next && busy === undefined) setConfirming(undefined);
        }}
        title={confirming ? actionLabel(confirming.action) : ''}
        description={t(
          confirming?.action === 'archive' ? 'admin.help.archive_body' : 'admin.help.publish_body',
          { title: article.title },
        )}
        destructive={confirming?.action === 'archive'}
        labels={{
          confirm: confirming ? actionLabel(confirming.action) : '',
          cancel: t('admin.common.cancel'),
        }}
        busy={busy !== undefined}
        onConfirm={() => confirming && void run(confirming)}
      />
    </section>
  );
}

function Translations({ article }: { article: HelpArticle }) {
  const query = useQuery(helpTranslationsQuery(article));
  return (
    <section
      aria-labelledby="help-translations"
      className="rounded-md border border-border p-4 text-body-sm"
      data-testid="help.translations"
    >
      <h2 id="help-translations" className="mb-2 text-heading-sm font-bold">
        {t('admin.help.translations')}
      </h2>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <p className="text-fg-2">{t('admin.help.translations_failed')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {query.data.map(({ locale, found, more }) => (
            <li key={locale} data-testid={`help.translation_${locale}`}>
              <span className="font-bold">{localeLabel(locale)}</span>{' '}
              {found ? (
                <>
                  <StatusBadge tone={contentStatusTone(found.status)}>
                    {contentStatusLabel(found.status)}
                  </StatusBadge>{' '}
                  <Link
                    to="/support/help/articles/$articleId"
                    params={{ articleId: found.id }}
                    className="underline"
                  >
                    {t('admin.help.open')}
                  </Link>
                </>
              ) : more ? (
                <Link
                  to="/support/help"
                  search={{ category: article.category_key, locale }}
                  className="underline"
                >
                  {t('admin.help.find_in_list')}
                </Link>
              ) : (
                <Link
                  to="/support/help/articles/new"
                  search={{ slug: article.slug, category: article.category_key, locale }}
                  className="underline"
                  data-testid={`help.add_${locale}`}
                >
                  {t('admin.help.add_translation')}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
