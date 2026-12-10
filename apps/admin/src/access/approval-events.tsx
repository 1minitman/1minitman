import type { QueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { approvalEvent } from '../lib/approvals';
import { t } from '../lib/i18n';

// A06 real time (MOD-01-ADM-04a): `approval.created` reaches the admins who may decide a new
// request, `approval.decided` its requester and decider. Each reads the approvals again; a
// decision also says so in a toast, with a link to the request. The events carry the id and the
// status only, never the payload or the reason.

export const APPROVAL_CREATED = 'approval.created';
export const APPROVAL_DECIDED = 'approval.decided';

/** Listens on the console's stream; returns nothing to clean up (the stream closes itself). */
export const listenForApprovals = (
  source: Pick<EventSource, 'addEventListener'>,
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  toast: (options: { message: ReactNode }) => void,
) => {
  const reread = () => {
    void queryClient.invalidateQueries({ queryKey: ['approvals'] });
    void queryClient.invalidateQueries({ queryKey: ['rbac', 'requests'] });
  };
  source.addEventListener(APPROVAL_CREATED, (event) => {
    if (approvalEvent((event as MessageEvent<string>).data)) reread();
  });
  source.addEventListener(APPROVAL_DECIDED, (event) => {
    const decided = approvalEvent((event as MessageEvent<string>).data);
    if (!decided) return;
    reread();
    if (!decided.status || decided.status === 'pending') return;
    toast({
      message: (
        <span>
          {t('admin.approvals.toast_decided', {
            status: t(`admin.approvals.status.${decided.status}`),
          })}{' '}
          <Link
            to="/access/approvals/$approvalId"
            params={{ approvalId: decided.id }}
            className="underline"
          >
            {t('admin.approvals.toast_view')}
          </Link>
        </span>
      ),
    });
  });
};
