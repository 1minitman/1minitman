import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import type { AdminCase, CaseKind } from '../lib/case-queue';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// A14's claim, claim-next and release (MOD-09-ADM-01a, P-0788; rules 13–14): each with its
// reason (the API requires one on a claim) and an Idempotency-Key, through step-up when the API
// asks. Another admin's live claim (409 `already_claimed`) and a case past claiming (409
// `illegal_state`) refresh the queue and say so; claim-next with nothing left (404) says so.

export type ClaimAction =
  | { kind: 'next'; caseKind: CaseKind }
  | { kind: 'claim'; item: AdminCase }
  | { kind: 'release'; item: AdminCase };

export const useCaseClaims = (onClaimed: (item: AdminCase) => void) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['safety'] });

  const run = async (action: ClaimAction, reason: string) => {
    const key = createActionKey();
    setBusy(true);
    try {
      const answer = (await stepUp.run(
        () =>
          key.run({ action: action.kind, reason }, (header) => {
            if (action.kind === 'next') {
              const body = { kind: action.caseKind, reason };
              return call(
                api.POST('/admin/v1/cases/claim-next', { params: { header }, body } as never),
              );
            }
            const path = { id: action.item.id };
            if (action.kind === 'claim') {
              return call(
                api.POST('/admin/v1/cases/{id}/claim', {
                  params: { path, header },
                  body: { reason },
                } as never),
              );
            }
            return call(
              api.POST('/admin/v1/cases/{id}/release', {
                params: { path, header },
                body: reason ? { reason } : {},
              } as never),
            );
          }),
        t(action.kind === 'release' ? 'admin.cases.release' : 'admin.cases.claim'),
      )) as AdminCase;
      await refresh();
      if (action.kind === 'release') {
        toast.show({ tone: 'success', message: t('admin.cases.released') });
      } else {
        toast.show({ tone: 'success', message: t('admin.cases.claimed') });
        onClaimed(answer);
      }
      return 'done' as const;
    } catch (error) {
      // Step-up cancelled: the reviewer may try again from the same dialog.
      if (isStepUpCancelled(error)) return 'cancelled' as const;
      const problem = problemOf(error);
      const message =
        problem.reason === 'already_claimed'
          ? t('admin.cases.refused_claimed')
          : problem.reason === 'illegal_state'
            ? t('admin.cases.refused_state')
            : problem.reason === 'not_found' && action.kind === 'next'
              ? t('admin.cases.nothing_left')
              : problemMessage(problem);
      toast.show({ tone: 'error', message });
      if (problem.reason === 'already_claimed' || problem.reason === 'illegal_state') {
        await refresh();
      }
      // A refusal ends the action: the dialog closes so the refreshed queue is in view.
      return 'refused' as const;
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
};
