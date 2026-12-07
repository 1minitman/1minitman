import { KeyValueList } from '@1minitman/ui-web';
import { createFileRoute } from '@tanstack/react-router';
import { t } from '../lib/i18n';
import { findNavItem } from '../shell/navigation';
import { NotFound } from '../shell/not-found';
import { PageHeader } from '../shell/page-header';

// Every module route that is not built yet lands here (admin spec M1: "empty module placeholders").
// Building a module = adding its own route file, which then takes precedence over this one.
export const Route = createFileRoute('/$')({ component: ModulePlaceholder });

function ModulePlaceholder() {
  const { _splat } = Route.useParams();
  const item = findNavItem(`/${_splat ?? ''}`);
  if (!item) return <NotFound />;

  return (
    <>
      <PageHeader
        title={t(item.label)}
        description={t('admin.shell.module_not_built', { milestone: item.milestone })}
      />
      <KeyValueList
        className="max-w-xl"
        items={[
          {
            id: 'spec',
            label: t('admin.shell.spec'),
            value: `ADMIN_UI_MODULES_FLOWS · ${item.module}`,
          },
          {
            id: 'permission',
            label: t('admin.shell.view_permission'),
            value: item.permission,
            code: true,
          },
        ]}
      />
    </>
  );
}
