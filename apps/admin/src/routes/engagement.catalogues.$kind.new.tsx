import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import {
  HANDLING_PERMISSION,
  KIND_ADD,
  KIND_TITLE,
  isCatalogueKind,
  type CatalogueKind,
} from '../lib/catalogues';
import { t } from '../lib/i18n';
import { CatalogueEditor } from '../engagement/catalogue-editor';
import { catalogueQuery, optionSetsQuery, useEnglishLabels } from '../engagement/catalogue-queries';
import { UnknownKind, catalogueCrumbs } from '../engagement/catalogue-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A24 `/engagement/catalogues/:kind/new` (MOD-02-ADM-03a): board A24e in create mode
// (GAP-MOD02-100), drawn for a later redraw. A new row is saved at once (201) with a reason.
// Adding needs 1024 px (Q17).
export const Route = createFileRoute('/engagement/catalogues/$kind/new')({ component: NewRow });

function NewRow() {
  const { kind } = Route.useParams();
  const wide = useMediaQuery('(min-width: 1024px)');
  const { me, holds } = useHolds();
  const known = isCatalogueKind(kind);
  const title = known ? t(KIND_ADD[kind]) : t('admin.catalogues.title');
  const header = (
    <PageHeader
      title={title}
      crumbs={catalogueCrumbs(
        ...(known
          ? [{ label: t(KIND_TITLE[kind]), to: `/engagement/catalogues/${kind}` }, { label: title }]
          : []),
      )}
    />
  );
  const blocked = !known ? (
    <UnknownKind />
  ) : !wide ? (
    <Notice title={t('admin.catalogues.larger_screen')} />
  ) : me &&
    (!holds('catalogues.manage') ||
      // A new report reason is a request under `abuse_rules.manage` (GAP-MOD02-119).
      (kind === 'report-reasons' && !holds(HANDLING_PERMISSION))) ? (
    <Notice tone="error" title={t('error.permission')} />
  ) : null;
  return (
    <>
      {header}
      {blocked ?? <NewRowForm kind={kind as CatalogueKind} />}
    </>
  );
}

function NewRowForm({ kind }: { kind: CatalogueKind }) {
  const navigate = useNavigate();
  const rows = useQuery(catalogueQuery(kind));
  const sets = useQuery({ ...optionSetsQuery, enabled: kind === 'options' });
  const english = useEnglishLabels(kind);
  const failed = rows.isError ? rows : sets.isError ? sets : undefined;
  if (failed) {
    return (
      <LoadFailed
        title={t('admin.catalogues.load_failed')}
        error={failed.error}
        onRetry={() => void failed.refetch()}
      />
    );
  }
  if (rows.isPending || (kind === 'options' && sets.isPending)) return <Loading />;
  const done = () => void navigate({ to: '/engagement/catalogues/$kind', params: { kind } });
  return (
    <CatalogueEditor
      kind={kind}
      rows={rows.data ?? []}
      sets={sets.data ?? []}
      english={english}
      onDone={done}
      onReload={() => void rows.refetch()}
    />
  );
}
