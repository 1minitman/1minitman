import { Notice } from '@1minitman/ui-web';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { t } from '../lib/i18n';
import { FlagEditor } from '../platform/flag-editor';
import { platformCrumbs } from '../platform/flag-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/flags/new` (MOD-02-ADM-01a): board A31b in create mode. A new flag
// is always a request a second admin approves (GAP-MOD02-18). Editing needs 1024 px (Q17).
export const Route = createFileRoute('/platform/flags/new')({ component: NewFlag });

function NewFlag() {
  const navigate = useNavigate();
  const wide = useMediaQuery('(min-width: 1024px)');
  const { me, holds } = useHolds();
  const title = t('admin.flags.new');
  const header = (
    <PageHeader
      title={title}
      crumbs={platformCrumbs(
        { label: t('admin.flags.title'), to: '/platform/flags' },
        { label: title },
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
  return (
    <>
      {header}
      <FlagEditor onDone={() => void navigate({ to: '/platform/flags' })} />
    </>
  );
}
