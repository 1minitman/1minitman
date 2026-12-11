import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import {
  HANDLING_PERMISSION,
  KIND_ADD,
  KIND_TITLE,
  detailHeader,
  detailText,
  displayLabel,
  englishLabel,
  isCatalogueKind,
  keyHeader,
  lastPage,
  pageRows,
  pagerText,
  rowId,
  rowKey,
  rowLabelKey,
  setText,
  sortOptions,
  type AnyRow,
  type CatalogueKind,
  type OptionSet,
} from '../lib/catalogues';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  REPORT_REASON_TARGET,
  catalogueQuery,
  optionSetsQuery,
  useEnglishLabels,
} from '../engagement/catalogue-queries';
import { FlagPendingNotices } from '../platform/flag-ui';
import { usePendingRequests } from '../platform/network-queries';
import { KindTabs, UnknownKind, catalogueCrumbs } from '../engagement/catalogue-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A24 `/engagement/catalogues/:kind` (MOD-02-ADM-03a), board A24d: one catalogue's
// rows, on and off, in the API's own order (options in their set's order), 50 to a page
// (GAP-MOD02-114). No usage counts, no delete (GAP-MOD02-96, -97); the English label comes from
// the translations when the admin may read them, else the console's own (GAP-MOD02-98). Adding a
// row needs 1024 px (Q17).
export const Route = createFileRoute('/engagement/catalogues/$kind/')({ component: Catalogue });

function Catalogue() {
  const { kind } = Route.useParams();
  const known = isCatalogueKind(kind);
  return (
    <>
      <CatalogueHeader kind={known ? kind : undefined} />
      {known ? <CatalogueBody key={kind} kind={kind} /> : <UnknownKind />}
    </>
  );
}

function CatalogueHeader({ kind }: { kind: CatalogueKind | undefined }) {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  return (
    <PageHeader
      title={t('admin.catalogues.title')}
      description={t('admin.catalogues.description')}
      crumbs={catalogueCrumbs(...(kind ? [{ label: t(KIND_TITLE[kind]) }] : []))}
      actions={
        kind &&
        wide &&
        holds('catalogues.manage') &&
        // A new report reason is a request under `abuse_rules.manage` (GAP-MOD02-119).
        (kind !== 'report-reasons' || holds(HANDLING_PERMISSION)) ? (
          <Button asChild>
            <Link
              to="/engagement/catalogues/$kind/new"
              params={{ kind }}
              data-testid="catalogues.add"
            >
              {t(KIND_ADD[kind])}
            </Link>
          </Button>
        ) : undefined
      }
    />
  );
}

function CatalogueBody({ kind }: { kind: CatalogueKind }) {
  const wide = useMediaQuery('(min-width: 1024px)');
  const query = useQuery(catalogueQuery(kind));
  const sets = useQuery({ ...optionSetsQuery, enabled: kind === 'options' });
  const english = useEnglishLabels(kind);
  const [page, setPage] = useState(0);
  const waiting = usePendingRequests(REPORT_REASON_TARGET, kind === 'report-reasons');
  const { names } = useAdminNames();

  if (query.isError) {
    return (
      <>
        <KindTabs current={kind} />
        <LoadFailed
          title={t('admin.catalogues.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending || (kind === 'options' && sets.isPending)) {
    return (
      <>
        <KindTabs current={kind} />
        <Loading />
      </>
    );
  }
  const setList: readonly OptionSet[] = sets.data ?? [];
  const rows: AnyRow[] =
    kind === 'options'
      ? sortOptions(
          query.data.flatMap((item) => (item.kind === 'options' ? [item.row] : [])),
          setList,
        ).map((row) => ({ kind: 'options', row }))
      : query.data;
  const setLabel = (key: string) => {
    const set = setList.find((one) => one.key === key);
    return set ? setText(set, englishLabel(set.label_key, english) ?? set.key) : key;
  };
  const shown = Math.min(page, lastPage(rows.length));

  return (
    <>
      <KindTabs current={kind} />
      {kind === 'report-reasons' ? (
        <FlagPendingNotices requests={waiting.requests} names={names} onlyMine={waiting.onlyMine} />
      ) : null}
      {rows.length === 0 ? (
        <EmptyState title={t('admin.catalogues.empty')} />
      ) : (
        <CatalogueTable
          kind={kind}
          rows={pageRows(rows, shown)}
          count={rows.length}
          english={english}
          setLabel={setLabel}
          pager={{
            summary: pagerText(rows.length, shown),
            hasPrevious: shown > 0,
            hasNext: shown < lastPage(rows.length),
            onPrevious: () => setPage(shown - 1),
            onNext: () => setPage(shown + 1),
          }}
        />
      )}
      {kind === 'options' ? (
        <p className="mt-4 text-fg-2">{t('admin.catalogues.footnote')}</p>
      ) : null}
      {!wide ? <Notice className="mt-4" title={t('admin.catalogues.larger_screen')} /> : null}
    </>
  );
}

function CatalogueTable({
  kind,
  rows,
  count,
  english,
  setLabel,
  pager,
}: {
  kind: CatalogueKind;
  rows: AnyRow[];
  count: number;
  english: ReadonlyMap<string, string> | undefined;
  setLabel: (key: string) => string;
  pager: {
    summary: string;
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
  };
}) {
  const label = (item: AnyRow) => displayLabel(item, english);
  const third = detailHeader(kind);
  const columns: DataTableColumn<AnyRow>[] = [
    {
      id: 'label',
      header: t('admin.catalogues.column_label'),
      priority: true,
      cell: (item) => (
        <span className="flex flex-col">
          <Link
            to="/engagement/catalogues/$kind/$id"
            params={{ kind, id: rowId(item) }}
            className="font-bold underline"
            data-testid="catalogues.open"
          >
            {label(item) ?? t('admin.catalogues.no_english')}
          </Link>
          <span className="font-mono text-body-sm break-all text-fg-2">{rowLabelKey(item)}</span>
          {item.kind === 'languages' ? (
            <span className="text-body-sm text-fg-2">
              {[item.row.native_name, ...item.row.aliases].join(' · ')}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'key',
      header: t(keyHeader(kind)),
      cell: (item) => <span className="font-mono break-all">{rowKey(item)}</span>,
    },
    ...(third
      ? [
          {
            id: 'detail',
            header: t(third),
            cell: (item: AnyRow) => detailText(item, setLabel),
          },
        ]
      : []),
    {
      id: 'status',
      header: t('admin.catalogues.column_status'),
      priority: true,
      cell: (item) => (
        <StatusBadge form={item.row.is_active ? 'solid' : 'soft'}>
          {t(item.row.is_active ? 'admin.catalogues.status_on' : 'admin.catalogues.status_off')}
        </StatusBadge>
      ),
    },
  ];
  return (
    <DataTable
      caption={t('admin.catalogues.caption', { count, kind: t(KIND_TITLE[kind]) })}
      columns={columns}
      rows={rows}
      getRowId={rowId}
      getRowLabel={(item) => label(item) ?? rowKey(item)}
      labels={dataTableLabels<AnyRow>(rows.length)}
      pager={pager}
      data-testid="catalogues.table"
    />
  );
}
