import { AdminInviteSchema } from '@1minitman/contracts';
import type { AdminDetail, AdminStatus } from './admins';
import type { MessageKey } from './i18n';
import type { ApiProblem } from './problem';
import { LIMITS } from './rbac';

// The A08 writes (MOD-01-ADM-06b): pure helpers for the invite form, the name edit, which
// actions an admin's page offers, and the sentence for each refusal. Every write but a plain
// unlock is a request a second admin approves (rule 7); the bounds of every field are the
// contract's own (`AdminInviteSchema`, `AdminUpdateSchema`).

export type AdminOp =
  'update' | 'resend' | 'suspend' | 'reactivate' | 'deactivate' | 'reset_mfa' | 'unlock';

/** The statuses each action is for, as the API checks them (`illegal_state` otherwise). */
const FOR_STATUS: Record<Exclude<AdminOp, 'unlock'>, readonly AdminStatus[]> = {
  update: ['invited', 'active', 'suspended'],
  resend: ['invited'],
  suspend: ['active'],
  reactivate: ['suspended'],
  deactivate: ['invited', 'active', 'suspended'],
  reset_mfa: ['active', 'suspended'],
};

/**
 * The actions an admin's page offers, in the order of the page. None on your own account (rule
 * 42: that is the security page's work); `admins.manage` for all but unlock, which needs
 * `admins.unlock` and a lock in force.
 */
export const adminActions = (
  admin: Pick<AdminDetail, 'id' | 'status' | 'lock'>,
  {
    meId,
    canManage,
    canUnlock,
  }: { meId: string | undefined; canManage: boolean; canUnlock: boolean },
): AdminOp[] => {
  if (meId === undefined || admin.id === meId) return [];
  const ops: AdminOp[] = [];
  if (canManage) {
    for (const op of Object.keys(FOR_STATUS) as (keyof typeof FOR_STATUS)[]) {
      if (FOR_STATUS[op].includes(admin.status)) ops.push(op);
    }
  }
  if (canUnlock && admin.lock.locked) ops.push('unlock');
  return ops;
};

const fieldOk = (field: 'email' | 'full_name' | 'display_name', value: string) =>
  AdminInviteSchema.shape[field].safeParse(value).success;

const reasonOk = (value: string) => {
  const length = [...value.trim()].length;
  return length >= LIMITS.reason.min && length <= LIMITS.reason.max;
};

export interface InviteDraft {
  fullName: string;
  displayName: string;
  email: string;
  roleIds: readonly string[];
  reason: string;
}
export type InviteField = 'full_name' | 'display_name' | 'email' | 'roles' | 'reason';

/** What to fix before an invite is sent, in the order of the form. */
export const inviteErrors = (draft: InviteDraft) => {
  const errors: { field: InviteField; message: MessageKey }[] = [];
  if (!fieldOk('full_name', draft.fullName)) {
    errors.push({ field: 'full_name', message: 'admin.admins.error_full_name' });
  }
  if (!fieldOk('display_name', draft.displayName)) {
    errors.push({ field: 'display_name', message: 'admin.admins.error_display_name' });
  }
  if (!fieldOk('email', draft.email)) {
    errors.push({ field: 'email', message: 'admin.admins.error_email' });
  }
  if (draft.roleIds.length === 0) {
    errors.push({ field: 'roles', message: 'admin.admins.error_roles' });
  }
  if (!reasonOk(draft.reason)) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

/**
 * `POST /admins/invite`. Each role is granted everywhere: a narrower grant is made with "Grant a
 * role" once the admin exists. The address is sent as typed; the API trims and lowers it.
 */
export const inviteBody = (draft: InviteDraft) => ({
  full_name: draft.fullName.trim(),
  display_name: draft.displayName.trim(),
  email: draft.email.trim(),
  roles: draft.roleIds.map((role_id) => ({ role_id, scope_kind: 'global' as const })),
  reason: draft.reason.trim(),
});

export interface NamesDraft {
  fullName: string;
  displayName: string;
}
export type NamesField = 'full_name' | 'display_name' | 'names';

/** What to fix before a name change is sent: valid names, and at least one of them new. */
export const namesErrors = (
  draft: NamesDraft,
  admin: Pick<AdminDetail, 'full_name' | 'display_name'>,
) => {
  const errors: { field: NamesField; message: MessageKey }[] = [];
  if (!fieldOk('full_name', draft.fullName)) {
    errors.push({ field: 'full_name', message: 'admin.admins.error_full_name' });
  }
  if (!fieldOk('display_name', draft.displayName)) {
    errors.push({ field: 'display_name', message: 'admin.admins.error_display_name' });
  }
  if (
    errors.length === 0 &&
    draft.fullName.trim() === admin.full_name &&
    draft.displayName.trim() === admin.display_name
  ) {
    errors.push({ field: 'names', message: 'admin.admins.error_names_unchanged' });
  }
  return errors;
};

/** `PATCH /admins/:id`: only the names that changed. */
export const namesBody = (
  draft: NamesDraft,
  admin: Pick<AdminDetail, 'full_name' | 'display_name'>,
  reason: string,
) => {
  const full = draft.fullName.trim();
  const display = draft.displayName.trim();
  return {
    ...(full === admin.full_name ? {} : { full_name: full }),
    ...(display === admin.display_name ? {} : { display_name: display }),
    reason: reason.trim(),
  };
};

/**
 * The page's own sentence for a refused A08 write, or undefined for the shared one.
 * `illegal_state` names the last super admin (rule 42), the break-glass account, or a status that
 * changed meanwhile. `permission` keeps the shared sentence: the API sends it both for your own
 * account (rule 42, which the page never offers) and for a permission lost meanwhile, and the
 * problem does not say which.
 */
export const adminRefusalKey = (
  problem: Pick<ApiProblem, 'reason' | 'cause' | 'errors'>,
  op: AdminOp | 'invite',
): MessageKey | undefined => {
  const { reason, cause, errors } = problem;
  if (reason === 'illegal_state') {
    if (cause === 'last_super_admin') return 'admin.admins.refused_last_super_admin';
    if (cause === 'break_glass') return 'admin.admins.refused_break_glass';
    if (op === 'unlock') return 'admin.admins.refused_not_locked';
    return 'admin.admins.refused_status_changed';
  }
  if (reason === 'duplicate' && op === 'invite') return 'admin.admins.refused_email_used';
  if (reason === 'validation') {
    if (errors.some((error) => error.path === 'email' && error.code === 'not_allowed')) {
      return 'admin.admins.refused_email_domain';
    }
  }
  return undefined;
};
