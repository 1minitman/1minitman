import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import {
  KIND_ITEM,
  KIND_TITLE,
  englishLabel,
  isCatalogueKind,
  rowKey,
  rowLabelKey,
  type CatalogueKind,
} from '../lib/catalogues';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { CatalogueEditor } from '../engagement/catalogue-editor';
import {
  catalogueQuery,
  optionSetsQuery,
  rowQuery,
  useEnglishLabels,
  validId,
} from '../engagement/catalogue-queries';
import { UnknownKind, catalogueCrumbs } from '../engagement/catalogue-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A24 `/engagement/catalogues/:kind/:id` (MOD-02-ADM-03a), board A24e: one row's
// form. A change is saved at once (200) with a reason and the `ETag` read; no delete, turn it
// off instead (rule 18, GAP-MOD02-97). Changing needs 1024 px (Q17).
export const Route = createFileRoute('/engagement/catalogues/$kind/$id')({ component: EditRow });

function EditRow() {
  const { kind, id } = Route.useParams();
  const known = isCatalogueKind(kind);
  if (!known) {
    return (
      <>
        <PageHeader title={t('admin.catalogues.title')} crumbs={catalogueCrumbs()} />
        <UnknownKind />
      </>
    );
  }
  return <EditKnown kind={kind} id={id} />;
}

function EditKnown({ kind, id }: { kind: CatalogueKind; id: string }) {
  const navigate = useNavigate();
  const wide = useMediaQuery('(min-width: 1024px)');
  const { me, holds } = useHolds();
  const valid = validId(kind, id);
  const query = useQuery({ ...rowQuery(kind, id), enabled: valid });
  const rows = useQuery(catalogueQuery(kind));
  const sets = useQuery({ ...optionSetsQuery, enabled: kind === 'options' });
  const english = useEnglishLabels(kind);
  const [reason, setReason] = useState('');
  const item = query.data?.item;
  const name = item ? (englishLabel(rowLabelKey(item), english) ?? rowKey(item)) : id;
  const title = t('admin.catalogues.edit_title', { item: t(KIND_ITEM[kind]) });
  const header = (
    <PageHeader
      title={title}
      description={item ? `${name} · ${t(KIND_TITLE[kind])}` : undefined}
      crumbs={catalogueCrumbs(
        { label: t(KIND_TITLE[kind]), to: `/engagement/catalogues/${kind}` },
        { label: title },
      )}
    />
  );
  const done = () => void navigate({ to: '/engagement/catalogues/$kind', params: { kind } });

  if (!wide) {
    return (
      <>
        {header}
        <Notice title={t('admin.catalogues.larger_screen')} />
      </>
    );
  }
  if (me && !holds('catalogues.manage')) {
    return (
      <>
        {header}
        <Notice tone="error" title={t('error.permission')} />
      </>
    );
  }
  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        {header}
        <Notice tone="error" title={t('admin.catalogues.not_found')} />
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.catalogues.row_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending || rows.isPending || (kind === 'options' && sets.isPending)) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  return (
    <>
      {header}
      <CatalogueEditor
        // A fresh read (after "Load the latest") starts the form again from the new row.
        key={query.data.etag}
        kind={kind}
        read={query.data}
        rows={rows.data ?? []}
        sets={sets.data ?? []}
        english={english}
        onDone={done}
        onReload={() => void query.refetch()}
        reason={reason}
        onReason={setReason}
      />
    </>
  );
}
