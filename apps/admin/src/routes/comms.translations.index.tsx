import {
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  Select,
  TextInput,
  useToast,
  type DataTableColumn,
  type DataTableSort,
} from '@1minitman/ui-web';
import type { AppLocale } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import {
  pendingQuery,
  translationsQuery,
  usePublish,
  type PublishOutcome,
} from '../comms/translation-queries';
import { LOCALE_HEADER, StateBadge } from '../comms/translation-ui';
import { lastPage, pageRows, pagerText } from '../lib/catalogues';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import {
  FILTER_LABEL,
  STATUS_FILTERS,
  TRANSLATED,
  cellState,
  englishBadge,
  localesToPublish,
  publishCount,
  type PendingCounts,
  matchesFilter,
  matchesSearch,
  pivot,
  prefixOf,
  publishListText,
  reviewedCount,
  sortEntries,
  usedByOptions,
  usedByText,
  type StatusFilter,
  type TranslationEntry,
} from '../lib/translations';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A25 `/comms/translations` (MOD-02-ADM-04a), board A25d: every key with its English,
// Pidgin and French and each one's review status, filtered, searched and sorted in the console
// (GAP-MOD02-124, -125); "Used by" from the key's prefix (rule 21, GAP-MOD02-127). "Publish N
// reviewed" publishes each locale with something reviewed (GAP-MOD02-128), from 1024 px (Q17).
// Each translated cell opens that key and locale on its own page (A25e, GAP-MOD02-131).
export const Route = createFileRoute('/comms/translations/')({ component: Translations });

const ANY = '';

function Translations() {
  const query = useQuery(translationsQuery);
  const wide = useMediaQuery('(min-width: 1024px)');
  const [dialog, setDialog] = useState(false);
  const entries = query.data ? pivot(query.data) : [];
  // P-1273 (TRX-1047): what a publish would change per locale, so the first publish after an
  // import (nothing reviewed) is offered; without the counts, the reviewed rows, as before.
  const pending = useQuery(pendingQuery);
  const count = publishCount(entries, pending.data);

  return (
    <>
      <PageHeader
        title={t('admin.translations.title')}
        description={t('admin.translations.description')}
        actions={
          wide && query.data ? (
            <span className="flex flex-col items-end gap-1">
              <Button
                onClick={() => setDialog(true)}
                disabled={count === 0}
                data-testid="translations.publish"
              >
                {count === 0
                  ? t('admin.translations.publish_none_button')
                  : t('admin.translations.publish_button', { count })}
              </Button>
              {count === 0 ? (
                <span className="text-body-sm text-fg-2">
                  {t('admin.translations.nothing_waiting')}
                </span>
              ) : null}
            </span>
          ) : undefined
        }
      />
      {query.isError ? (
        <LoadFailed
          title={t('admin.translations.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <TranslationList entries={entries} />
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.translations.larger_screen')} /> : null}
      <PublishDialog
        pending={pending.data}
        open={dialog}
        entries={entries}
        onClose={() => setDialog(false)}
      />
    </>
  );
}

function TranslationList({ entries }: { entries: TranslationEntry[] }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [usedBy, setUsedBy] = useState(ANY);
  const [sort, setSort] = useState<DataTableSort>({ columnId: 'key', direction: 'asc' });
  const [page, setPage] = useState(0);
  const reset =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setPage(0);
    };

  const shown = sortEntries(
    entries.filter(
      (entry) =>
        matchesFilter(entry, filter) &&
        matchesSearch(entry, search) &&
        (usedBy === ANY || prefixOf(entry.key) === usedBy),
    ),
    sort.direction,
  );
  const at = Math.min(page, lastPage(shown.length));

  return (
    <>
      <div
        role="search"
        aria-label={t('admin.translations.filter_label')}
        className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2"
      >
        <TextInput
          type="search"
          aria-label={t('admin.translations.search')}
          placeholder={t('admin.translations.search')}
          value={search}
          onChange={(event) => reset(setSearch)(event.target.value)}
          leading={<Search aria-hidden focusable={false} className="size-4" />}
          frameClassName="w-72"
          data-testid="translations.search"
        />
        <SegmentedControl
          label={t('admin.translations.status_filter')}
          options={STATUS_FILTERS.map((value) => ({ value, label: t(FILTER_LABEL[value]) }))}
          value={filter}
          onChange={(value) => reset(setFilter)(value as StatusFilter)}
          data-testid="translations.filter"
        />
        <Select
          aria-label={t('admin.translations.used_by_filter')}
          value={usedBy}
          onChange={(event) => reset(setUsedBy)(event.target.value)}
          data-testid="translations.used-by"
        >
          <option value={ANY}>{t('admin.translations.used_by_any')}</option>
          {usedByOptions(entries).map((option) => (
            <option key={option.prefix} value={option.prefix}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
      {shown.length === 0 ? (
        <EmptyState title={t('admin.translations.empty')} />
      ) : (
        <TranslationTable
          rows={pageRows(shown, at)}
          caption={t('admin.translations.caption', { shown: shown.length, count: entries.length })}
          sort={sort}
          onSortChange={(next) => {
            setSort(next);
            setPage(0);
          }}
          pager={{
            summary: pagerText(shown.length, at),
            hasPrevious: at > 0,
            hasNext: at < lastPage(shown.length),
            onPrevious: () => setPage(at - 1),
            onNext: () => setPage(at + 1),
          }}
        />
      )}
    </>
  );
}

/**
 * A locale's cell: its text, or English in secondary text where it is missing, as a link to the
 * key's page in that locale (A25e, GAP-MOD02-131).
 */
const LocaleCell = ({ entry, locale }: { entry: TranslationEntry; locale: AppLocale }) => {
  const row = entry.rows[locale];
  const state = locale === 'en' ? englishBadge(entry) : cellState(entry, locale);
  return (
    <span className="flex flex-col items-start gap-1" data-testid={`translations.${locale}`}>
      <Link
        to="/comms/translations/$key"
        params={{ key: entry.key }}
        search={{ locale }}
        className={row ? 'underline' : 'text-fg-2 underline'}
      >
        {row?.value ?? entry.rows.en?.value}
        <span className="sr-only">
          {`, ${t('admin.translations.open_cell', { key: entry.key, locale: t(LOCALE_HEADER[locale]) })}`}
        </span>
      </Link>
      {state ? <StateBadge state={state} /> : null}
    </span>
  );
};

function TranslationTable({
  rows,
  caption,
  sort,
  onSortChange,
  pager,
}: {
  rows: TranslationEntry[];
  caption: string;
  sort: DataTableSort;
  onSortChange: (sort: DataTableSort) => void;
  pager: {
    summary: string;
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
  };
}) {
  const columns: DataTableColumn<TranslationEntry>[] = [
    {
      id: 'key',
      header: t('admin.translations.column_key'),
      priority: true,
      sortable: true,
      cell: (entry) => (
        <Link
          to="/comms/translations/$key"
          params={{ key: entry.key }}
          className="font-mono text-body-sm break-all underline"
        >
          {entry.key}
        </Link>
      ),
    },
    {
      id: 'en',
      header: t(LOCALE_HEADER.en),
      priority: true,
      cell: (entry) => <LocaleCell entry={entry} locale="en" />,
    },
    ...TRANSLATED.map((locale) => ({
      id: locale,
      header: t(LOCALE_HEADER[locale]),
      cell: (entry: TranslationEntry) => <LocaleCell entry={entry} locale={locale} />,
    })),
    {
      id: 'used',
      header: t('admin.translations.column_used_by'),
      cell: (entry) => usedByText(prefixOf(entry.key)),
    },
  ];
  return (
    <DataTable
      caption={caption}
      columns={columns}
      rows={rows}
      getRowId={(entry) => entry.key}
      getRowLabel={(entry) => entry.key}
      labels={dataTableLabels<TranslationEntry>(rows.length)}
      sort={sort}
      onSortChange={onSortChange}
      pager={pager}
      data-testid="translations.table"
    />
  );
}

/** The toast or message for a publish's outcome (GAP-MOD02-129, -130). */
const outcomeMessage = (failure: unknown) => {
  const problem = problemOf(failure);
  if (problem.status === 503) return t('admin.translations.publish_unavailable');
  if (problem.reason === 'illegal_state') return t('admin.translations.nothing_waiting');
  return problemMessage(problem);
};

function PublishDialog({
  open,
  entries,
  pending,
  onClose,
}: {
  open: boolean;
  entries: TranslationEntry[];
  pending: PendingCounts | undefined;
  onClose: () => void;
}) {
  const publish = usePublish();
  const toast = useToast();
  const count = publishCount(entries, pending);
  const reviewed = reviewedCount(entries);
  // Published rows not live yet (an import): the rest of the count, beyond what is reviewed.
  const unreviewed = Math.max(0, count - reviewed);
  const description = [
    reviewed > 0 ? t('admin.translations.publish_body', { list: publishListText(entries) }) : '',
    unreviewed > 0 ? t('admin.translations.publish_unreviewed', { count: unreviewed }) : '',
  ]
    .filter(Boolean)
    .join(' ');
  const report = (outcome: PublishOutcome) => {
    const changed = outcome.published.reduce((sum, one) => sum + one.changed, 0);
    if (outcome.published.length > 0) {
      toast.show({
        tone: 'success',
        message: t('admin.translations.published', { count: changed }),
      });
    }
    for (const failure of outcome.failed) {
      toast.show({
        tone: 'error',
        message: t('admin.translations.publish_failed', {
          locale: t(LOCALE_HEADER[failure.locale]),
          why: outcomeMessage(failure.error),
        }),
      });
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !publish.isPending) onClose();
      }}
      title={t('admin.translations.publish_title', { count })}
      description={description}
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{
        confirm: t(
          count === 1
            ? 'admin.translations.publish_confirm_one'
            : 'admin.translations.publish_confirm',
          { count },
        ),
        cancel: t('admin.common.cancel'),
      }}
      busy={publish.isPending}
      onConfirm={(reason) =>
        publish.mutate(
          { locales: localesToPublish(entries, pending), reason },
          {
            onSuccess: (outcome) => {
              onClose();
              report(outcome);
            },
          },
        )
      }
    />
  );
}
