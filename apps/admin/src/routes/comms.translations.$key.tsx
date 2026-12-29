import { isStepUpCancelled } from '../auth/step-up';
import { Button, Field, Notice, TextArea, useToast, useInvalidSubmit } from '@1minitman/ui-web';
import { APP_LOCALES, type AppLocale } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { ErrorSummary, LoadFailed, Loading, ReasonField } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  translationQuery,
  useReviewTranslation,
  useSaveTranslation,
} from '../comms/translation-queries';
import { LOCALE_HEADER, StateBadge } from '../comms/translation-ui';
import { t } from '../lib/i18n';
import { problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import {
  REVIEW_BLOCK_TEXT,
  characterCount,
  defaultLocale,
  icuError,
  icuErrorText,
  isLocale,
  isTranslationKey,
  previewForms,
  reviewBlock,
  tooLong,
} from '../lib/translation-editor';
import {
  STATE_LABEL,
  cellState,
  pivot,
  prefixOf,
  usedByText,
  type TranslationEntry,
  type TranslationRow,
} from '../lib/translations';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';
import { useValidSearch } from '../lib/route-search';

// Admin spec A25 `/comms/translations/:key` (MOD-02-ADM-04b), board A25e: one key in one
// language. The language is `?locale=` with a link per language (GAP-MOD02-131); a save is a
// draft by this admin, reviewed by someone else before the next publish (rule 19). The ICU check
// and preview run here with the API's parser (GAP-MOD02-134, -135). Editing needs 1024 px (Q17).
export const Route = createFileRoute('/comms/translations/$key')({
  validateSearch: (search: Record<string, unknown>): { locale?: AppLocale } =>
    isLocale(search.locale) ? { locale: search.locale } : {},
  component: TranslationPage,
});

const crumbs = (key: string) => [
  { label: t('admin.nav.group_communications'), to: '/comms/translations' },
  { label: t('admin.translations.title'), to: '/comms/translations' },
  { label: key },
];

function TranslationPage() {
  const { key } = Route.useParams();
  const search = useValidSearch(Route);
  const valid = isTranslationKey(key);
  const query = useQuery({ ...translationQuery(key), enabled: valid });
  const entry = query.data ? pivot(query.data)[0] : undefined;
  const english = entry?.rows.en;

  if (!valid || (query.isSuccess && !english)) return <UnknownKey translationKey={key} />;
  if (query.isError) {
    return (
      <>
        <PageHeader title={key} crumbs={crumbs(key)} />
        <LoadFailed
          title={t('admin.translation.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (!entry || !english) {
    return (
      <>
        <PageHeader title={key} crumbs={crumbs(key)} />
        <Loading />
      </>
    );
  }
  const locale = search.locale ?? defaultLocale(entry);
  return (
    <>
      <PageHeader title={key} description={subLine(english)} crumbs={crumbs(key)} />
      <LocaleLinks entry={entry} current={locale} />
      <Editor key={locale} entry={entry} locale={locale} />
    </>
  );
}

/** Description · Used by · the length limit (GAP-MOD02-132). */
const subLine = (english: TranslationRow) =>
  [
    english.description,
    t('admin.translation.used_by', { surface: usedByText(prefixOf(english.key)) }),
    english.max_length === null
      ? null
      : t('admin.translation.max_length', { count: english.max_length }),
  ]
    .filter(Boolean)
    .join(' · ');

const UnknownKey = ({ translationKey }: { translationKey: string }) => (
  <>
    <PageHeader title={t('admin.translations.title')} crumbs={crumbs(translationKey)} />
    <div data-testid="translation.unknown">
      <Notice tone="error" title={t('admin.translation.unknown', { key: translationKey })}>
        <Link to="/comms/translations" className="underline">
          {t('admin.translation.back')}
        </Link>
      </Notice>
    </div>
  </>
);

const LocaleLinks = ({ entry, current }: { entry: TranslationEntry; current: AppLocale }) => (
  <nav
    aria-label={t('admin.translation.locales_label')}
    className="mb-4"
    data-testid="translation.locales"
  >
    <ul className="flex flex-wrap gap-2">
      {APP_LOCALES.map((locale) => (
        <li key={locale}>
          <Link
            to="/comms/translations/$key"
            params={{ key: entry.key }}
            search={{ locale }}
            aria-current={locale === current ? 'page' : undefined}
            className={
              locale === current
                ? 'inline-flex min-h-10 items-center gap-2 rounded-sm bg-inverse-bg px-3 font-semibold text-inverse-fg'
                : // P-1080 (TRX-856): the control border (3:1), not the divider colour.
                  'inline-flex min-h-10 items-center gap-2 rounded-sm border border-border-strong px-3 font-semibold'
            }
          >
            {t(LOCALE_HEADER[locale])}
            <span className="sr-only">{`, ${t(STATE_LABEL[cellState(entry, locale)])}`}</span>
          </Link>
        </li>
      ))}
    </ul>
  </nav>
);

const FIELD = { value: 'translation-value', reason: 'translation-reason' } as const;

/** The words for a refused save or review (GAP-MOD02-138). */
const valueRefusal = (problem: ApiProblem): string | undefined => {
  const field = problem.errors.find((error) => error.path === 'value');
  if (!field) return undefined;
  if (field.code === 'too_long') return t('admin.translation.value_too_long');
  if (field.code === 'not_allowed') return t('admin.translation.value_not_allowed');
  return t('admin.translation.value_invalid');
};

const refusalText = (problem: ApiProblem, locale: AppLocale): string => {
  if (problem.reason === 'illegal_state') {
    const language = t(LOCALE_HEADER[locale]);
    if (problem.cause === 'publish_first')
      return t('admin.translation.publish_first', { locale: language });
    if (problem.cause === 'own_edit') return t('admin.translation.own_edit', { locale: language });
    if (problem.cause === 'not_reviewable') return t('admin.translation.not_reviewable');
  }
  return problemMessage(problem);
};

function Editor({ entry, locale }: { entry: TranslationEntry; locale: AppLocale }) {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { me } = useHolds();
  const { names, allowed: namesAllowed } = useAdminNames();
  const toast = useToast();
  const save = useSaveTranslation();
  const review = useReviewTranslation();
  const english = entry.rows.en as TranslationRow;
  const row = entry.rows[locale];
  const saved = row?.value ?? '';
  const [value, setValue] = useState(saved);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const [serverValueError, setServerValueError] = useState<string>();
  const [refusal, setRefusal] = useState<string>();

  const language = t(LOCALE_HEADER[locale]);
  const isIcu = row?.is_icu ?? english.is_icu;
  const maxLength = row?.max_length ?? english.max_length;
  const changed = value !== saved;
  const icu = isIcu && value !== '' ? icuError(value) : null;
  const block = reviewBlock(row, me?.admin.id, changed);
  const busy = save.isPending || review.isPending;

  const valueError =
    serverValueError ??
    (icu
      ? icuErrorText(icu)
      : tooLong(value, maxLength)
        ? t('admin.translation.too_long', { max: maxLength ?? 0, count: characterCount(value) })
        : tried && value.trim() === ''
          ? t('admin.translation.empty')
          : undefined);
  const reasonError =
    tried && reason.trim().length < LIMITS.reason.min
      ? t('admin.sessions.reason_too_short', { min: LIMITS.reason.min })
      : tried && reason.length > LIMITS.reason.max
        ? t('admin.sessions.reason_too_long', { max: LIMITS.reason.max })
        : undefined;
  const reasonOk = reason.trim().length >= LIMITS.reason.min && reason.length <= LIMITS.reason.max;
  const errors = tried
    ? [
        ...(valueError ? [{ id: FIELD.value, message: valueError }] : []),
        ...(reasonError ? [{ id: FIELD.reason, message: reasonError }] : []),
      ]
    : [];

  const onSave = () => {
    setTried(true);
    setRefusal(undefined);
    if (value.trim() === '' || icu || tooLong(value, maxLength) || !reasonOk) {
      focusInvalid();
      return;
    }
    save.mutate(
      {
        key: entry.key,
        locale,
        value,
        reason,
        ...(row
          ? {}
          : {
              copied: {
                description: english.description,
                max_length: english.max_length,
                is_icu: english.is_icu,
              },
            }),
      },
      {
        onSuccess: () => {
          setReason('');
          setTried(false);
          toast.show({
            tone: 'success',
            message: t('admin.translation.saved', { locale: language }),
          });
        },
        onError: (error) => {
          if (isStepUpCancelled(error)) return;
          const problem = problemOf(error);
          const onField = valueRefusal(problem);
          if (onField) setServerValueError(onField);
          else setRefusal(refusalText(problem, locale));
        },
      },
    );
  };

  const onReview = () => {
    setTried(true);
    setRefusal(undefined);
    if (block) return;
    if (!reasonOk) {
      focusInvalid();
      return;
    }
    review.mutate(
      { key: entry.key, locale, reason },
      {
        onSuccess: () => {
          setReason('');
          setTried(false);
          toast.show({
            tone: 'success',
            message: t('admin.translation.reviewed', { locale: language }),
          });
        },
        onError: (error) => {
          if (!isStepUpCancelled(error)) setRefusal(refusalText(problemOf(error), locale));
        },
      },
    );
  };

  const who = (id: string | null, at: string | null) => {
    if (!at) return t('admin.translation.not_yet');
    const time = formatDayTime(at);
    // Rule 44: a name only when the admin may read admins; otherwise the time alone.
    return id && namesAllowed && names.has(id)
      ? t('admin.flags.changed_by', { name: names.get(id) ?? '', time })
      : time;
  };

  return (
    <div ref={summaryScope} className="flex flex-col gap-6" data-testid="translation.editor">
      {locale !== 'en' ? (
        <section className="flex flex-col gap-1" data-testid="translation.source">
          <h2 className="font-bold">{t('admin.translation.source_title')}</h2>
          <p className="rounded-sm border border-border bg-surface p-3 whitespace-pre-wrap">
            {english.value}
          </p>
        </section>
      ) : null}

      {refusal ? (
        <div data-testid="translation.refusal">
          <Notice tone="error" title={refusal} />
        </div>
      ) : null}
      <ErrorSummary errors={errors} focused />

      {wide ? (
        <Field
          id={FIELD.value}
          label={t('admin.translation.field_label', { locale: language })}
          hint={isIcu ? t('admin.translation.icu_hint') : undefined}
          required
          error={valueError}
          counter={maxLength === null ? undefined : { value, max: maxLength }}
        >
          {(control) => (
            <TextArea
              {...control}
              rows={4}
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                setServerValueError(undefined);
              }}
              data-testid="translation.value"
            />
          )}
        </Field>
      ) : (
        <section className="flex flex-col gap-1">
          <h2 className="font-bold">{t('admin.translation.field_label', { locale: language })}</h2>
          <p className="whitespace-pre-wrap">{saved || t('admin.translation.no_text')}</p>
          <Notice title={t('admin.translation.larger_screen')} />
        </section>
      )}

      {isIcu ? <Preview value={wide ? value : saved} /> : null}

      <section className="flex flex-col gap-2" data-testid="translation.status">
        <h2 className="font-bold">{t('admin.translation.status_title')}</h2>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          <dt className="text-fg-2">{t('admin.translation.status')}</dt>
          <dd>
            <StateBadge state={cellState(entry, locale)} />
          </dd>
          <dt className="text-fg-2">{t('admin.translation.last_edited')}</dt>
          <dd data-testid="translation.last-edited">
            {row ? who(row.updated_by, row.updated_at) : t('admin.translation.not_yet')}
          </dd>
          <dt className="text-fg-2">{t('admin.translation.reviewed_by')}</dt>
          <dd data-testid="translation.reviewed-by">
            {who(row?.reviewed_by ?? null, row?.reviewed_at ?? null)}
          </dd>
        </dl>
        {block === 'own' ? (
          <div data-testid="translation.own-edit">
            <Notice tone="info" title={t('admin.translation.own_edit', { locale: language })} />
          </div>
        ) : null}
      </section>

      {wide ? (
        <>
          <ReasonField id={FIELD.reason} value={reason} onChange={setReason} error={reasonError} />
          <div className="flex flex-wrap items-start gap-3">
            <Link to="/comms/translations" className="inline-flex min-h-10 items-center underline">
              {t('admin.common.cancel')}
            </Link>
            <Button
              variant="secondary"
              onClick={onSave}
              disabled={!changed || busy}
              loading={save.isPending}
              data-testid="translation.save"
            >
              {t('admin.translation.save')}
            </Button>
            <span className="flex flex-col gap-1">
              <Button
                onClick={onReview}
                disabled={block !== null || busy}
                loading={review.isPending}
                data-testid="translation.review"
              >
                {t('admin.translation.review')}
              </Button>
              {block && block !== 'own' ? (
                <span className="text-body-sm text-fg-2" data-testid="translation.review-why">
                  {t(REVIEW_BLOCK_TEXT[block], { locale: language })}
                </span>
              ) : null}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Each plural or select form with a sample, so a reviewer reads every one (GAP-MOD02-135). */
function Preview({ value }: { value: string }) {
  const forms = previewForms(value, true);
  return (
    <section className="flex flex-col gap-2" data-testid="translation.preview">
      <h2 className="font-bold">{t('admin.translation.preview_title')}</h2>
      {forms === null ? (
        <p className="text-fg-2">{t('admin.translation.preview_broken')}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {forms.map((form, index) => (
            <li key={`${form.label ?? ''}:${index}`}>
              {form.label ? <span className="font-mono text-fg-2">{form.label}: </span> : null}
              <span>{form.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
