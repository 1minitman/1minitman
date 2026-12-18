import { KeyValueList } from '@1minitman/ui-web';
import { t } from '../lib/i18n';
import { findNavItem } from './navigation';
import { NotFound } from './not-found';
import { PageHeader } from './page-header';

/**
 * A navigation page whose module is not built yet: its name, milestone, spec and view
 * permission; any other path is "not found". Shared by the catch-all route and by routes whose
 * parameter may also be a sibling module's path (`/members/privacy` beside `/members/{id}`).
 */
export function ModulePlaceholder({ path }: { path: string }) {
  const item = findNavItem(path);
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
