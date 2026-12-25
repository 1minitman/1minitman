import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import type { decideBody } from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { anyFieldError, call, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';

// A14's decide and watch writes (MOD-09-ADM-01b, P-0789; rules 18, 20, 26). Each with an
// Idempotency-Key, through step-up when the API asks. Decide answers:
// - 200: decided; 202: a ban waiting for its second admin, the case still claimed (rule 20);
// - 422 on `off_ladder_reason`: the decision is not the ladder's suggestion (rule 26); the panel
//   asks why and the reviewer sends again (GAP-MOD09-89: no read of the suggestion beforehand);
// - 409 `already_claimed` / `illegal_state`: the case moved on; it is read again and said so;
// - 422 on another field (P-1021, X8): the length, the scope, the reason code or the reviewer's
//   reason; each is said under its own field and the form is kept;
// - 503 `dependency_unavailable`: the action cannot run now; the form is kept.

/** P-1021 (X8): the decide fields the API may refuse besides `off_ladder_reason`. */
export type DecideField = 'reason_code' | 'duration' | 'scope' | 'reason';
export type DecideRefused = Partial<Record<DecideField, string>>;

const DECIDE_PATHS: Readonly<Record<string, DecideField>> = {
  reason_code: 'reason_code',
  duration_hours: 'duration',
  scope: 'scope',
  reason: 'reason',
};
const DECIDE_LABEL: Record<DecideField, MessageKey> = {
  reason_code: 'admin.case_decide.reason_code',
  duration: 'admin.case_decide.duration',
  scope: 'admin.case_decide.scope',
  reason: 'admin.case_decide.admin_reason',
};

export type DecideOutcome =
  | 'decided'
  | 'pending_approval'
  | 'off_ladder'
  | 'refused'
  | 'kept'
  | 'cancelled'
  | { invalid: DecideRefused };

export const useCaseDecide = (caseId: string) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['safety'] });

  const decide = async (body: ReturnType<typeof decideBody>): Promise<DecideOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      const answer = (await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(
              api.POST('/admin/v1/cases/{id}/decide', {
                params: { path: { id: caseId }, header },
                body,
              } as never),
            ),
          ),
        t('admin.case_decide.decide'),
      )) as Record<string, unknown>;
      await refresh();
      if ('approval_id' in answer) {
        toast.show({ tone: 'success', message: t('admin.case_decide.sent_for_approval') });
        return 'pending_approval';
      }
      toast.show({ tone: 'success', message: t('admin.case_decide.decided') });
      return 'decided';
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled';
      const problem = problemOf(error);
      if (problem.errors.some((e) => e.path === 'off_ladder_reason')) {
        toast.show({ tone: 'error', message: t('admin.case_decide.off_ladder_needed') });
        return 'off_ladder';
      }
      const fields = fieldErrorsOf(problem, DECIDE_PATHS, (field) => t(DECIDE_LABEL[field]));
      if (anyFieldError(fields)) return { invalid: fields };
      if (problem.reason === 'already_claimed' || problem.reason === 'illegal_state') {
        toast.show({
          tone: 'error',
          message: t(
            problem.reason === 'already_claimed'
              ? 'admin.cases.refused_claimed'
              : 'admin.case_decide.refused_state',
          ),
        });
        await refresh();
        return 'refused';
      }
      toast.show({
        tone: 'error',
        message:
          problem.reason === 'dependency_unavailable'
            ? t('admin.case_decide.unavailable')
            : problemMessage(problem),
      });
      return 'kept';
    } finally {
      setBusy(false);
    }
  };

  return { decide, busy };
};

/** Watch or stop watching: the watchers are told when the case is decided. */
export const useCaseWatch = (caseId: string) => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const toggle = async (watching: boolean) => {
    const key = createActionKey();
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run({ watching }, (header) => {
            const init = { params: { path: { id: caseId }, header } } as never;
            return call(
              watching
                ? api.DELETE('/admin/v1/cases/{id}/watch', init)
                : api.PUT('/admin/v1/cases/{id}/watch', init),
            );
          }),
        t(watching ? 'admin.case_decide.unwatch' : 'admin.case_decide.watch'),
      );
      await queryClient.invalidateQueries({ queryKey: ['safety', 'case', caseId] });
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
      }
    } finally {
      setBusy(false);
    }
  };
  return { toggle, busy };
};
