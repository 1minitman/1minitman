import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { FlagEditor } from '../platform/flag-editor';
import { flagQuery } from '../platform/flag-queries';
import { platformCrumbs } from '../platform/flag-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/flags/:key` (MOD-02-ADM-01a), board A31b: one flag's description,
// state, share and rules, its member overrides and its history. A change is a request a second
// admin approves (GAP-MOD02-18), sent with the version the page read (`If-Match`). Editing needs
// 1024 px (Q17); a smaller screen is sent back to the list.
export const Route = createFileRoute('/platform/flags/$key')({ component: EditFlag });

function EditFlag() {
  const { key } = Route.useParams();
  const navigate = useNavigate();
  const wide = useMediaQuery('(min-width: 1024px)');
  const { me, holds } = useHolds();
  const query = useQuery(flagQuery(key));
  const header = (
    <PageHeader
      title={key}
      description={query.data?.flag.description}
      crumbs={platformCrumbs(
        { label: t('admin.flags.title'), to: '/platform/flags' },
        { label: key },
      )}
    />
  );
  if (!wide) {
    return (
      <>
        {header}
        <Notice title={t('admin.rbac.larger_screen')} />
      </>
    );
  }
  if (me && !holds('config.flags')) {
    return (
      <>
        {header}
        <Notice tone="error" title={t('error.permission')} />
      </>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return problemOf(query.error).reason === 'not_found' ? (
      <>
        {header}
        <Notice tone="error" title={t('admin.flags.not_found')} />
      </>
    ) : (
      <LoadFailed
        title={t('admin.flags.flag_load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <>
      {header}
      <FlagEditor
        key={query.data.flag.key}
        read={query.data}
        onDone={() => void navigate({ to: '/platform/flags' })}
      />
    </>
  );
}
