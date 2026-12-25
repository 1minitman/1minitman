import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import { linkEtag, type IdentityLink } from '../lib/risk';

// A17's risk writes (MOD-09-ADM-03 part c, P-0795). Reviewing a related-account link is direct
// (200, `cases.claim`, `If-Match` as the link's review time: 412 reloads). A device ban or its
// lifting is always an approval request (202, `users.ban` held globally); a device already banned,
// or not banned, is 409 `illegal_state`, said as the API's problem. Each send has its own
// `Idempotency-Key` and runs through step-up when asked.

export type RiskOutcome<T> =
  | { kind: 'done'; value: T }
  | { kind: 'stale' }
  | { kind: 'invalid'; problem: ApiProblem }
  | { kind: 'refused'; problem: ApiProblem }
  | { kind: 'kept' }
  | { kind: 'cancelled' };

export const useRiskActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const send = async <T>(
    label: string,
    body: Record<string, unknown>,
    request: (header: Record<string, string>) => Promise<unknown>,
  ): Promise<RiskOutcome<T>> => {
    const key = createActionKey();
    setBusy(true);
    try {
      const value = (await stepUp.run(() => key.run(body, request), label)) as T;
      await queryClient.invalidateQueries({ queryKey: ['safety', 'risk'] });
      return { kind: 'done', value };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (problem.reason === 'precondition_failed') return { kind: 'stale' };
      if (problem.reason === 'validation') return { kind: 'invalid', problem };
      if (problem.reason === 'illegal_state') {
        // P-1016 (A4): the item changed under the admin (a device already banned, or no longer
        // banned): the lists are read again, so the panel shows where it stands now.
        await queryClient.invalidateQueries({ queryKey: ['safety', 'risk'] });
        return { kind: 'refused', problem };
      }
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return { kind: 'kept' };
    } finally {
      setBusy(false);
    }
  };

  const reviewLink = (
    link: IdentityLink,
    reviewStatus: 'confirmed' | 'not_duplicate',
    reason: string,
  ) => {
    const body = { review_status: reviewStatus, reason };
    return send<IdentityLink>(t('admin.risk.review_send'), body, (header) =>
      call(
        api.PATCH('/admin/v1/risk/identity-links/{id}', {
          params: { path: { id: link.id }, header: { ...header, 'if-match': linkEtag(link) } },
          body,
        } as never),
      ),
    );
  };

  const banDevice = (hash: string, banReason: string, reason: string) => {
    const body = { ban_reason: banReason.trim(), reason };
    return send<SentRequest>(t('admin.risk.ban_send'), body, (header) =>
      call(
        api.POST('/admin/v1/risk/devices/{hash}/ban', {
          params: { path: { hash }, header },
          body,
        } as never),
      ),
    );
  };

  const unbanDevice = (hash: string, reason: string) => {
    const body = { reason };
    return send<SentRequest>(t('admin.risk.unban_send'), body, (header) =>
      call(
        api.POST('/admin/v1/risk/devices/{hash}/unban', {
          params: { path: { hash }, header },
          body,
        } as never),
      ),
    );
  };

  return { reviewLink, banDevice, unbanDevice, busy };
};
