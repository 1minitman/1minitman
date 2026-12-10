import { Button, ConfirmDialog, useToast } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { LIMITS, heldRoleKeys, type Role } from '../lib/rbac';
import { useMediaQuery } from '../shell/use-media-query';
import { useHolds } from './rbac-queries';
import type { SentRequest } from './rbac-ui';
import { refusalMessage, useRbacWrites } from './rbac-writes';

// The role actions of A05 (MOD-01-ADM-03b): copy, edit, retire and restore. They need
// `roles.manage` and a screen of 600 px or more (A05 has no mobile write, [ADM §1.7]). System
// roles are only copied (rule 26); a role the admin holds offers no retire or restore
// (GAP-MOD01-40, point 10).

/** Whether this admin can write roles and grants on this screen. */
export const useCanManage = () => {
  const { holds } = useHolds();
  const phone = useMediaQuery('(max-width: 599px)');
  return holds('roles.manage') && !phone;
};

type RoleLike = Pick<Role, 'id' | 'key' | 'name' | 'is_system' | 'archived_at'>;
export type Lifecycle = 'retire' | 'restore';

/** What a role offers this admin, in board order. */
export const useRoleOffers = () => {
  const { me } = useHolds();
  const held = heldRoleKeys(me?.roles);
  return (role: RoleLike) => {
    if (role.is_system) return { edit: false, lifecycle: undefined };
    return {
      edit: true,
      lifecycle: held.has(role.key)
        ? undefined
        : role.archived_at === null
          ? ('retire' as const)
          : ('restore' as const),
    };
  };
};

/** Copy, Edit and Retire or Restore, as small buttons on a row or a page head. */
export function RoleActionButtons({
  role,
  onLifecycle,
  testIdPrefix,
}: {
  role: RoleLike;
  onLifecycle: (role: RoleLike, action: Lifecycle) => void;
  testIdPrefix: string;
}) {
  const offers = useRoleOffers()(role);
  return (
    <span className="flex flex-wrap gap-1">
      <Button asChild variant="ghost" size="compact">
        <Link
          to="/access/roles/new"
          search={{ from: role.id }}
          aria-label={t('admin.roles.copy_label', { role: role.name })}
          data-testid={`${testIdPrefix}.copy`}
        >
          {t('admin.roles.copy')}
        </Link>
      </Button>
      {offers.edit ? (
        <Button asChild variant="ghost" size="compact">
          <Link
            to="/access/roles/$roleId/edit"
            params={{ roleId: role.id }}
            aria-label={t('admin.roles.edit_label', { role: role.name })}
            data-testid={`${testIdPrefix}.edit`}
          >
            {t('admin.roles.edit')}
          </Link>
        </Button>
      ) : null}
      {offers.lifecycle ? (
        <Button
          variant="ghost"
          size="compact"
          aria-label={t(
            offers.lifecycle === 'retire'
              ? 'admin.roles.retire_label'
              : 'admin.roles.restore_label',
            { role: role.name },
          )}
          onClick={() => onLifecycle(role, offers.lifecycle as Lifecycle)}
          data-testid={`${testIdPrefix}.${offers.lifecycle}`}
        >
          {t(offers.lifecycle === 'retire' ? 'admin.roles.retire' : 'admin.roles.restore')}
        </Button>
      ) : null}
    </span>
  );
}

/** The state of the retire / restore dialog of a page. */
export const useLifecycleDialog = () => {
  const [target, setTarget] = useState<{ role: RoleLike; action: Lifecycle }>();
  return {
    target,
    open: (role: RoleLike, action: Lifecycle) => setTarget({ role, action }),
    close: () => setTarget(undefined),
  };
};

/** Retire or restore a role: a reason, then a request for a second admin. */
export function LifecycleDialog({
  target,
  onClose,
  onSent,
}: {
  target: { role: RoleLike; action: Lifecycle } | undefined;
  onClose: () => void;
  onSent: (sent: readonly SentRequest[]) => void;
}) {
  const writes = useRbacWrites();
  const toast = useToast();
  const retire = target?.action === 'retire';
  const name = target?.role.name ?? '';
  return (
    <ConfirmDialog
      open={target !== undefined}
      onOpenChange={(open) => {
        if (!open && !writes.isPending) onClose();
      }}
      title={t(retire ? 'admin.roles.retire_title' : 'admin.roles.restore_title', { role: name })}
      description={t(retire ? 'admin.roles.retire_body' : 'admin.roles.restore_body')}
      note={t('admin.rbac.approval_note')}
      destructive={retire}
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{ confirm: t('admin.rbac.send_for_approval'), cancel: t('admin.common.cancel') }}
      busy={writes.isPending}
      onConfirm={(reason) => {
        if (!target) return;
        const action = target.action;
        writes.mutate([{ op: action, roleId: target.role.id, body: { reason } }], {
          onSuccess: (result) => {
            if (result.cancelled) return;
            onClose();
            if (result.failure === undefined) onSent(result.sent);
            else toast.show({ tone: 'error', message: refusalMessage(result.failure, action) });
          },
        });
      }}
    />
  );
}
