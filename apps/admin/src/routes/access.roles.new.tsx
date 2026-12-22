import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { BuilderNote, RoleBuilder } from '../access/role-builder';
import { permissionsQuery, roleQuery, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { useMediaQuery } from '../shell/use-media-query';
import { useValidSearch } from '../lib/route-search';

// Admin spec A05 `/access/roles/new` (MOD-01-ADM-03b), board A05c: a new custom role, or with
// `?from=<role id>` a copy of one (any role, system ones included).
interface NewRoleSearch {
  from?: string;
}

export const Route = createFileRoute('/access/roles/new')({
  validateSearch: (search: Record<string, unknown>): NewRoleSearch =>
    typeof search.from === 'string' ? { from: search.from } : {},
  component: NewRole,
});

function NewRole() {
  const { from } = useValidSearch(Route);
  const phone = useMediaQuery('(max-width: 599px)');
  const { me, holds } = useHolds();
  const catalogue = useQuery(permissionsQuery);
  const source = useQuery({ ...roleQuery(from ?? ''), enabled: from !== undefined });

  const title = t('admin.builder.title_new');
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
  if (catalogue.isPending || (from !== undefined && source.isPending)) return <Loading />;
  if (catalogue.isError || source.isError) {
    return (
      <LoadFailed
        title={t('admin.builder.load_failed')}
        error={catalogue.error ?? source.error}
        onRetry={() => {
          void catalogue.refetch();
          void source.refetch();
        }}
      />
    );
  }
  return (
    <RoleBuilder
      key={from ?? 'new'}
      kind={from === undefined ? 'new' : 'clone'}
      role={source.data}
      catalogue={catalogue.data.items}
    />
  );
}
