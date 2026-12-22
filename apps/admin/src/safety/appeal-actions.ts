import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { decideBody, type AppealDecision, type AppealDetail } from '../lib/appeals';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// A16's appeal writes (MOD-09-ADM-03, P-0793; rules 24–25): claim, then decide, each with the
// admin's reason and an Idempotency-Key, through step-up when asked. The original decider is 409
// `illegal_state` with cause `original_decider` (rule 24); another admin's claim is 409
// `already_claimed`; a decided or withdrawn appeal 409 `illegal_state`. Overturning a ban goes for
// the unban approval (202). Each answer reads the appeal again.

export type AppealOutcome =
  | { kind: 'done' }
  | { kind: 'sent'; request: SentRequest }
  | { kind: 'refused'; why: 'original_decider' | 'already_claimed' | 'illegal_state' }
  | { kind: 'kept' }
  | { kind: 'cancelled' };

export const useAppealActions = (appeal: AppealDetail) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['safety'] });
  const path = { id: appeal.id };

  const run = async (
    label: string,
    body: Record<string, unknown>,
    send: (header: Record<string, string>) => Promise<unknown>,
    done: string,
  ): Promise<AppealOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      const answer = (await stepUp.run(() => key.run(body, send), label)) as Record<
        string,
        unknown
      >;
      await refresh();
      if (answer && answer.status === 'pending' && typeof answer.approval_id === 'string') {
        return { kind: 'sent', request: answer as unknown as SentRequest };
      }
      toast.show({ tone: 'success', message: done });
      return { kind: 'done' };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (problem.reason === 'already_claimed' || problem.reason === 'illegal_state') {
        await refresh();
        return {
          kind: 'refused',
          why: problem.cause === 'original_decider' ? 'original_decider' : problem.reason,
        };
      }
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return { kind: 'kept' };
    } finally {
      setBusy(false);
    }
  };

  const claim = (reason: string) => {
    const body = { reason: reason.trim() };
    return run(
      t('admin.appeals.claim'),
      body,
      (header) =>
        call(api.POST('/admin/v1/appeals/{id}/claim', { params: { path, header }, body } as never)),
      t('admin.appeals.claimed'),
    );
  };

  const decide = (decision: AppealDecision, note: string, reason: string) => {
    const body = decideBody(decision, note, reason);
    return run(
      t('admin.appeals.decide'),
      body,
      (header) =>
        call(
          api.POST('/admin/v1/appeals/{id}/decide', { params: { path, header }, body } as never),
        ),
      t(decision === 'uphold' ? 'admin.appeals.upheld_done' : 'admin.appeals.overturned_done'),
    );
  };

  return { claim, decide, busy };
};
