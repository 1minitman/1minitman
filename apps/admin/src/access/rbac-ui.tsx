import {
  ApprovalNotice,
  ERROR_SUMMARY_ATTRIBUTE,
  Button,
  ErrorState,
  Field,
  TextArea,
  LoadingRegion,
  Notice,
  Skeleton,
  StatusBadge,
} from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { needsStepUp } from '../auth/step-up';
import { StepUpGate } from '../auth/step-up-gate';
import { actionLabel } from '../lib/approvals';
import { t } from '../lib/i18n';
import { errorStateLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import type { Crumb } from '../shell/page-title';
import {
  LIMITS,
  adminName,
  hoursLeft,
  permissionChange,
  roleRequests,
  shortId,
  type Approval,
  type Permission,
} from '../lib/rbac';

// Parts the A05 pages share (MOD-01-ADM-03): type and status badges, the flags of a permission,
// and the banners for a role's requests (waiting, or the latest one not approved).

export const RoleTypeBadge = ({ isSystem }: { isSystem: boolean }) => (
  <StatusBadge form={isSystem ? 'soft' : 'outline'}>
    {t(isSystem ? 'admin.rbac.system' : 'admin.rbac.custom')}
  </StatusBadge>
);

export const RoleStatusBadge = ({ retired }: { retired: boolean }) =>
  retired ? (
    <StatusBadge form="soft">{t('admin.rbac.retired')}</StatusBadge>
  ) : (
    <StatusBadge tone="success">{t('admin.rbac.active')}</StatusBadge>
  );

/** "Reason", "Approval" (solid) and "Confirm it's you", as the role pages show them. */
export const PermissionFlags = ({ permission }: { permission?: Permission }) =>
  permission ? (
    <span className="flex shrink-0 flex-wrap justify-end gap-1">
      {permission.requires_reason ? <StatusBadge>{t('admin.rbac.flag_reason')}</StatusBadge> : null}
      {permission.requires_approval ? (
        <StatusBadge form="solid">{t('admin.rbac.flag_approval')}</StatusBadge>
      ) : null}
      {permission.requires_reauth ? <StatusBadge>{t('admin.rbac.flag_reauth')}</StatusBadge> : null}
    </span>
  ) : null;

/** Links to a request on the approvals page (A06, `MOD-01-ADM-04a`). */
export const ViewRequest = ({ id }: { id: string }) => (
  <Button asChild variant="ghost" size="compact">
    <Link
      to="/access/approvals/$approvalId"
      params={{ approvalId: id }}
      data-testid="rbac.view-request"
    >
      {t('admin.approval.view_request')}
    </Link>
  </Button>
);

/** One waiting request as the banner's sentence: what changes, on which role, sent by whom. */
export const requestSentence = (
  request: Approval,
  roleName: string,
  names: ReadonlyMap<string, string>,
) => {
  const admin = adminName(request.requested_by, names);
  if (request.action === 'role.permissions.set') {
    const { added, removed } = permissionChange(request);
    return t('admin.rbac.pending_permissions', {
      role: roleName,
      added: added.length,
      removed: removed.length,
      admin,
    });
  }
  return t('admin.rbac.pending_other', {
    action: actionLabel(request.action),
    role: roleName,
    admin,
  });
};

/** A request waiting for a second admin: what it changes, its expiry and a link to it. */
export const PendingNotice = ({
  request,
  roleName,
  names,
  onlyMine = false,
}: {
  request: Approval;
  roleName: string;
  names: ReadonlyMap<string, string>;
  /** Without `approvals.read` the page reads only the admin's own requests, and says so. */
  onlyMine?: boolean;
}) => (
  <Notice
    tone="warning"
    title={t(onlyMine ? 'admin.rbac.pending_title_mine' : 'admin.rbac.pending_title')}
    action={<ViewRequest id={request.id} />}
  >
    <span data-testid="rbac.pending">
      {requestSentence(request, roleName, names)} ·{' '}
      {t('admin.approval.expires_in_hours', { hours: hoursLeft(request.expires_at) })} ·{' '}
      <span className="font-mono">{shortId(request.id)}</span>
    </span>
  </Notice>
);

/**
 * The banners of a role's requests: each one still waiting, then the latest decision when it was
 * a rejection, with the approver's note (GAP-MOD01-40).
 */
export const RoleRequestBanners = ({
  requests,
  roleId,
  roleName,
  names,
  onlyMine = false,
}: {
  requests: readonly Approval[];
  roleId: string;
  roleName: string;
  names: ReadonlyMap<string, string>;
  onlyMine?: boolean;
}) => {
  const { pending, rejected } = roleRequests(requests, roleId);
  if (pending.length === 0 && !rejected) return null;
  return (
    <div className="mb-4 flex flex-col gap-2">
      {pending.map((request) => (
        <PendingNotice
          key={request.id}
          request={request}
          roleName={roleName}
          names={names}
          onlyMine={onlyMine}
        />
      ))}
      {rejected ? (
        <Notice
          tone="error"
          title={
            rejected.decision_note
              ? t('admin.rbac.rejected', {
                  action: actionLabel(rejected.action),
                  note: rejected.decision_note,
                })
              : t('admin.rbac.rejected_plain', { action: actionLabel(rejected.action) })
          }
          action={<ViewRequest id={rejected.id} />}
        />
      ) : null}
    </div>
  );
};

/** The skeleton a page shows while its reads are on the way (after 300 ms). */
export const Loading = () => (
  <LoadingRegion
    loading
    label={t('admin.common.loading')}
    skeleton={<Skeleton className="h-48 w-full" />}
  >
    {null}
  </LoadingRegion>
);

/**
 * A read that failed: the reason, the request id and "Try again". A read refused for want of a
 * fresh check (`reauth_required`, P-1015) offers "Confirm it's you" instead, then reads again:
 * "Try again" alone would only be refused once more.
 */
export const LoadFailed = ({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) =>
  needsStepUp(error) ? (
    <StepUpGate action={t('admin.step_up.action_see_page')} onConfirmed={onRetry} />
  ) : (
    <ErrorState
      title={title}
      message={problemMessage(problemOf(error))}
      requestId={problemOf(error).requestId}
      onRetry={onRetry}
      labels={errorStateLabels()}
    />
  );

/** "Admin & Access ›" then the page's own crumbs, as on every A05 board. */
export const accessCrumbs = (...rest: Crumb[]): Crumb[] => [
  { label: t('admin.nav.group_admin_and_access'), to: '/access/admins' },
  ...rest,
];

/** A request the API accepted (202): nothing changes until a second admin approves it. */
export interface SentRequest {
  approval_id: string;
  expires_at: string;
}

/**
 * "Sent for approval" with the request's short id, its expiry and a link to it (A01
 * ApprovalNotice). No approver is named: every admin who can approve it sees it (GAP-MOD01-40,
 * point 8).
 */
export const SentNotices = ({ sent }: { sent: readonly SentRequest[] }) =>
  sent.length === 0 ? null : (
    <div className="mb-4 flex flex-col gap-2" data-testid="rbac.sent">
      {sent.map((request) => (
        <ApprovalNotice
          key={request.approval_id}
          title={t('admin.rbac.sent_title')}
          approvalId={shortId(request.approval_id)}
          idLabel={t('admin.approval.id')}
          expires={t('admin.approval.expires_in_hours', {
            hours: hoursLeft(request.expires_at),
          })}
          action={<ViewRequest id={request.approval_id} />}
        />
      ))}
    </div>
  );

/** The reason every A05 write takes (5 to 2,000 characters), shown in the audit log. */
export const ReasonField = ({
  id,
  value,
  onChange,
  error,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) => (
  <Field
    id={id}
    label={t('admin.sessions.reason')}
    requirement={t('admin.sessions.reason_requirement')}
    required
    error={error}
    counter={{ value, max: LIMITS.reason.max }}
  >
    {(control) => (
      <TextArea
        {...control}
        rows={3}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        data-testid="rbac.reason"
      />
    )}
  </Field>
);

/**
 * The list of fields to fix, each a link to its field, shown when a send is refused. By default
 * it is announced as an alert. P-1079 (TRX-855): with `focused`, the form moves focus to it
 * instead (`useInvalidSubmit`), so it is read once, on focus, and is not also a live region.
 */
export const ErrorSummary = ({
  errors,
  focused = false,
}: {
  errors: readonly { id: string; message: string }[];
  focused?: boolean;
}) =>
  errors.length === 0 ? null : (
    <div
      {...(focused ? { [ERROR_SUMMARY_ATTRIBUTE]: '' } : { role: 'alert' })}
      tabIndex={-1}
      className="rounded-sm border-2 border-error p-4"
      data-testid="rbac.error-summary"
    >
      <p className="font-bold">{t('admin.common.fields_need_fixing', { count: errors.length })}</p>
      <ul className="mt-2 list-disc pl-5">
        {errors.map((error) => (
          <li key={error.id}>
            <a className="underline" href={`#${error.id}`}>
              {error.message}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );

/** The requests a page sent, newest first, each shown as a "Sent for approval" notice. */
export const useSent = () => {
  const [sent, setSent] = useState<SentRequest[]>([]);
  return {
    sent,
    add: (requests: readonly SentRequest[]) => setSent((current) => [...requests, ...current]),
  };
};
