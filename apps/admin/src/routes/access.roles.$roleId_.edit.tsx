import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { BuilderNote, RoleBuilder } from '../access/role-builder';
import { permissionsQuery, roleQuery, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A05 `/access/roles/:id/edit` (MOD-01-ADM-03b), board A05c in edit mode: a custom
// role's name, description, holder limit and permissions. The key never changes; system roles
// are never edited (rule 26). A role the admin holds keeps its permissions as they are (rule 28).
export const Route = createFileRoute('/access/roles/$roleId_/edit')({ component: EditRole });

function EditRole() {
  const { roleId } = Route.useParams();
  const phone = useMediaQuery('(max-width: 599px)');
  const { me, holds } = useHolds();
  const catalogue = useQuery(permissionsQuery);
  const role = useQuery(roleQuery(roleId));

  const title = t('admin.roles.edit');
  if (phone) {
    return (
      <BuilderNote title={title}>
        <Notice title={t('admin.rbac.larger_screen')} />
      </BuilderNote>
    );
  }
  if (me && !holds('roles.manage')) {
    return (
      <BuilderNote title={title}>
        <Notice tone="error" title={t('error.permission')} />
      </BuilderNote>
    );
  }
  if (catalogue.isPending || role.isPending) return <Loading />;
  if (catalogue.isError || role.isError) {
    return (
      <LoadFailed
        title={t('admin.builder.load_failed')}
        error={catalogue.error ?? role.error}
        onRetry={() => {
          void catalogue.refetch();
          void role.refetch();
        }}
      />
    );
  }
  if (role.data.is_system) {
    return (
      <BuilderNote title={title}>
        <Notice title={t('admin.role.system_note')} />
      </BuilderNote>
    );
  }
  return <RoleBuilder key={roleId} kind="edit" role={role.data} catalogue={catalogue.data.items} />;
}
