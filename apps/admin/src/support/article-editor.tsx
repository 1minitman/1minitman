import {
  Button,
  Checkbox,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  HELP_AUDIENCES,
  HELP_LOCALES,
  HELP_PLANS,
  HELP_PLATFORMS,
  articleCreate,
  articleErrors,
  articleForm,
  articlePatch,
  emptyArticleForm,
  type ArticleField,
  type ArticleForm,
  type HelpArticle,
  type HelpAudience,
  type HelpCategory,
  type HelpLocale,
} from '../lib/help';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { audienceLabel, localeLabel } from './help-ui';

// A27's article editor (MOD-14-ADM, P-0743): one locale's row. A new draft, or a change sent as
// only what changed with `If-Match` = the version. Any change to an article past draft sends it
// back to draft (its approval and native review void), and a published one keeps serving its live
// revision until the next publish: the editor says so before Save. Every write carries a reason.
// P-1201 (TRX-975): the audience, members (the default) or staff (the console's Help page).

const FIELD_ERROR: Record<ArticleField, MessageKey> = {
  category: 'admin.help.error_category',
  slug: 'admin.help.error_slug',
  title: 'admin.help.error_title',
  summary: 'admin.help.error_summary',
  steps: 'admin.help.error_steps',
  body: 'admin.help.error_body',
  ctaLabelKey: 'admin.help.error_cta_label',
  ctaDeepLink: 'admin.help.error_deep_link',
  related: 'admin.help.error_related',
  platforms: 'admin.help.error_platforms',
  reason: 'admin.help.error_reason',
};

/** A 422's field paths, as the editor's fields. */
const FIELD_OF_PATH: Record<string, ArticleField> = {
  category_key: 'category',
  slug: 'slug',
  title: 'title',
  summary: 'summary',
  steps: 'steps',
  body_md: 'body',
  cta_label_key: 'ctaLabelKey',
  cta_deep_link: 'ctaDeepLink',
  related_ids: 'related',
  platforms: 'platforms',
};

export function ArticleEditor({
  article,
  etag,
  start,
  categories,
  onSaved,
  onReload,
}: {
  /** The row to change, or undefined for a new draft. */
  article: HelpArticle | undefined;
  etag?: string;
  /** A new draft's first values (a translation starts from its slug and category). */
  start?: Partial<ArticleForm>;
  categories: readonly HelpCategory[];
  onSaved: (saved: HelpArticle) => Promise<void> | void;
  onReload?: () => Promise<void> | void;
}) {
  const toast = useToast();
  const stepUp = useStepUp();
  const createKey = useActionKey();
  const editKey = useActionKey();
  const [form, setForm] = useState<ArticleForm>(() =>
    article ? articleForm(article) : emptyArticleForm(start),
  );
  const [shown, setShown] = useState<ArticleField[]>([]);
  const [refused, setRefused] = useState<ArticleField[]>([]);
  const [duplicate, setDuplicate] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const patch = article ? articlePatch(article, form) : null;
  const unchanged = article !== undefined && patch === null;
  const set = (next: Partial<ArticleForm>) => {
    setForm((current) => ({ ...current, ...next }));
    setRefused((list) => list.filter((field) => !(field in next)));
  };
  const errorOf = (field: ArticleField) =>
    field === 'slug' && duplicate
      ? t('admin.help.error_duplicate_slug')
      : refused.includes(field) || (shown.includes(field) && articleErrors(form).includes(field))
        ? t(FIELD_ERROR[field])
        : undefined;

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const save = async () => {
    const errors = articleErrors(form);
    setShown(errors);
    setDuplicate(false);
    setRefused([]);
    if (errors.length > 0) focusInvalid();
    if (errors.length > 0 || unchanged) return;
    setBusy(true);
    try {
      let saved: HelpArticle | undefined;
      await stepUp.run(async () => {
        if (article) {
          // The key goes with this edit of this version (P-0994): a retry is answered once.
          const ifMatch = etag ?? '';
          saved = (await editKey.run({ ifMatch, patch }, (header) =>
            call(
              api.PATCH('/admin/v1/help/articles/{id}', {
                params: { path: { id: article.id }, header: { ...header, 'if-match': ifMatch } },
                body: patch,
              } as never),
            ),
          )) as HelpArticle;
        } else {
          const body = articleCreate(form);
          saved = (await createKey.run(body, (header) =>
            call(api.POST('/admin/v1/help/articles', { params: { header }, body } as never)),
          )) as HelpArticle;
        }
      }, t('admin.help.save'));
      if (saved) {
        toast.show({
          tone: 'success',
          message: t(article ? 'admin.help.article_saved' : 'admin.help.article_created'),
        });
        await onSaved(saved);
      }
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        if (problem.reason === 'precondition_failed') setStale(true);
        else if (problem.reason === 'duplicate') setDuplicate(true);
        else {
          const fields = problem.errors
            .map((item) => FIELD_OF_PATH[item.path.split('.')[0] ?? ''])
            .filter((field): field is ArticleField => field !== undefined);
          if (problem.reason === 'validation' && fields.length > 0) setRefused(fields);
          else toast.show({ tone: 'error', message: problemMessage(problem) });
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const toggle = <K extends 'plans' | 'platforms'>(key: K, value: ArticleForm[K][number]) => {
    const list = form[key] as string[];
    set({
      [key]: list.includes(value) ? list.filter((item) => item !== value) : [...list, value],
    } as Partial<ArticleForm>);
  };

  const line = (
    field: 'title' | 'summary' | 'ctaLabelKey' | 'ctaDeepLink' | 'slug',
    label: MessageKey,
    max: number,
    extra: { optional?: boolean; hint?: string; mono?: boolean } = {},
  ) => (
    <Field
      label={t(label)}
      {...(extra.optional ? { requirement: t('admin.common.optional') } : { required: true })}
      {...(extra.hint ? { hint: extra.hint } : {})}
      error={errorOf(field)}
      counter={{ value: form[field], max }}
    >
      {(control) => (
        <TextInput
          {...control}
          value={form[field]}
          maxLength={max}
          className={extra.mono ? 'font-mono' : undefined}
          onChange={(event) => {
            set({ [field]: event.target.value } as Partial<ArticleForm>);
            if (field === 'slug') setDuplicate(false);
          }}
          data-testid={`help.${field}`}
        />
      )}
    </Field>
  );

  return (
    <section aria-label={t('admin.help.editor')} data-testid="help.editor">
      {stale ? (
        <div className="mb-3" data-testid="help.stale">
          <Notice live tone="warning" title={t('admin.help.stale')}>
            <Button variant="secondary" size="compact" onClick={() => void onReload?.()}>
              {t('admin.help.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      {article && article.status !== 'draft' ? (
        <div className="mb-3" data-testid="help.back_to_draft">
          <Notice
            tone="info"
            title={t(
              article.live_revision_id
                ? 'admin.help.edit_returns_draft_live'
                : 'admin.help.edit_returns_draft',
            )}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={t('admin.help.category')} required error={errorOf('category')}>
            {(control) => (
              <Select
                {...control}
                value={form.category}
                onChange={(event) => set({ category: event.target.value })}
                data-testid="help.category_key"
              >
                <option value="">{t('admin.help.choose_category')}</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.key}>
                    {category.key}
                    {category.is_active ? '' : ` (${t('admin.help.inactive')})`}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {article ? (
            <p className="text-body-sm">
              <span className="block font-bold">{t('admin.help.column_locale')}</span>
              <span data-testid="help.locale_fixed">{localeLabel(article.locale)}</span>
            </p>
          ) : (
            <Field label={t('admin.help.column_locale')} required>
              {(control) => (
                <Select
                  {...control}
                  value={form.locale}
                  onChange={(event) => set({ locale: event.target.value as HelpLocale })}
                  data-testid="help.locale_pick"
                >
                  {HELP_LOCALES.map((locale) => (
                    <option key={locale} value={locale}>
                      {localeLabel(locale)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
        </div>
        <Field label={t('admin.help.audience')} required hint={t('admin.help.audience_hint')}>
          {(control) => (
            <Select
              {...control}
              value={form.audience}
              onChange={(event) => set({ audience: event.target.value as HelpAudience })}
              data-testid="help.audience_pick"
            >
              {HELP_AUDIENCES.map((audience) => (
                <option key={audience} value={audience}>
                  {audienceLabel(audience)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {article && form.audience !== article.audience ? (
          <div data-testid="help.audience_republish">
            <Notice tone="info" title={t('admin.help.audience_republish')} />
          </div>
        ) : null}
        {line('slug', 'admin.help.slug', 80, { hint: t('admin.help.slug_hint'), mono: true })}
        {line('title', 'admin.help.article_title', 80)}
        {line('summary', 'admin.help.summary', 160, { optional: true })}
        <Field
          label={t('admin.help.steps')}
          requirement={t('admin.common.optional')}
          hint={t('admin.help.steps_hint')}
          error={errorOf('steps')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.steps}
              rows={5}
              onChange={(event) => set({ steps: event.target.value })}
              data-testid="help.steps"
            />
          )}
        </Field>
        <Field
          label={t('admin.help.body')}
          requirement={t('admin.common.optional')}
          hint={t('admin.help.body_hint')}
          error={errorOf('body')}
          counter={{ value: form.body, max: 20000 }}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.body}
              maxLength={20000}
              rows={8}
              className="font-mono"
              onChange={(event) => set({ body: event.target.value })}
              data-testid="help.body"
            />
          )}
        </Field>
        <div className="grid gap-3 md:grid-cols-2">
          {line('ctaLabelKey', 'admin.help.cta_label_key', 120, {
            optional: true,
            hint: t('admin.help.title_key_hint'),
            mono: true,
          })}
          {line('ctaDeepLink', 'admin.help.cta_deep_link', 120, { optional: true, mono: true })}
        </div>
        <Field
          label={t('admin.help.related')}
          requirement={t('admin.common.optional')}
          hint={t('admin.help.related_hint')}
          error={errorOf('related')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.related}
              rows={2}
              className="font-mono"
              onChange={(event) => set({ related: event.target.value })}
              data-testid="help.related"
            />
          )}
        </Field>
        <fieldset className="flex flex-wrap items-center gap-3 text-body-sm">
          <legend className="mb-1 font-bold">{t('admin.help.plans')}</legend>
          {HELP_PLANS.map((plan) => (
            <label key={plan} className="inline-flex items-center gap-1">
              <Checkbox
                checked={form.plans.includes(plan)}
                onChange={() => toggle('plans', plan)}
                data-testid={`help.plan_${plan}`}
              />
              {t(`admin.help.plan_${plan}` as MessageKey)}
            </label>
          ))}
          <span className="text-caption text-fg-2">{t('admin.help.plans_hint')}</span>
        </fieldset>
        <fieldset className="flex flex-wrap items-center gap-3 text-body-sm">
          <legend className="mb-1 font-bold">{t('admin.help.platforms')}</legend>
          {HELP_PLATFORMS.map((platform) => (
            <label key={platform} className="inline-flex items-center gap-1">
              <Checkbox
                checked={form.platforms.includes(platform)}
                onChange={() => toggle('platforms', platform)}
                data-testid={`help.platform_${platform}`}
              />
              {t(`admin.help.platform_${platform}` as MessageKey)}
            </label>
          ))}
          {errorOf('platforms') ? (
            <span className="text-body-sm text-error" role="alert">
              {errorOf('platforms')}
            </span>
          ) : null}
        </fieldset>
        <label className="inline-flex items-center gap-1 text-body-sm">
          <Checkbox
            checked={form.popular}
            onChange={(event) => set({ popular: event.target.checked })}
            data-testid="help.popular"
          />
          {t('admin.help.popular_label')}
        </label>
        <Field
          label={t('admin.help.reason')}
          required
          hint={t('admin.help.reason_hint')}
          error={errorOf('reason')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.reason}
              maxLength={2000}
              rows={2}
              onChange={(event) => set({ reason: event.target.value })}
              data-testid="help.reason"
            />
          )}
        </Field>
        {unchanged ? (
          <p className="text-body-sm text-fg-2" data-testid="help.unchanged">
            {t('admin.help.unchanged')}
          </p>
        ) : null}
        <div>
          <Button
            disabled={busy || unchanged}
            loading={busy}
            onClick={() => void save()}
            data-testid="help.save"
          >
            {t(article ? 'admin.help.save' : 'admin.help.create_draft')}
          </Button>
        </div>
      </div>
    </section>
  );
}
