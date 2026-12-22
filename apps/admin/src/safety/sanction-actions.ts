import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import {
  ladderBody,
  ladderEtag,
  reasonCreateBody,
  reasonEtag,
  reasonPatchBody,
  type LadderDraft,
  type ReasonDraft,
  type SanctionReason,
  type SanctionsLadder,
} from '../lib/sanctions';

// A16's ladder and reason code writes (MOD-09-ADM-03 part b, P-0794). Each is an approval request
// (202) naming the request: nothing changes until a second admin approves. A change sends
// `If-Match` as what it read (412: reload); each send has its own `Idempotency-Key` and runs
// through step-up when asked. A refusal the form can show by field comes back as `invalid`; a
// reason code still used by an active safety macro is refused as `illegal_state`, said as the API's
// problem text.

export type SanctionSendOutcome =
  | { kind: 'sent'; request: SentRequest }
  | { kind: 'stale' }
  | { kind: 'duplicate' }
  | { kind: 'invalid'; problem: ApiProblem }
  | { kind: 'refused'; problem: ApiProblem }
  | { kind: 'kept' }
  | { kind: 'cancelled' };

export const useSanctionActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const send = async (
    label: string,
    body: Record<string, unknown>,
    request: (header: Record<string, string>) => Promise<unknown>,
  ): Promise<SanctionSendOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      const accepted = (await stepUp.run(() => key.run(body, request), label)) as SentRequest;
      await queryClient.invalidateQueries({ queryKey: ['safety', 'sanctions'] });
      return { kind: 'sent', request: accepted };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (problem.reason === 'precondition_failed') return { kind: 'stale' };
      if (problem.reason === 'duplicate') return { kind: 'duplicate' };
      if (problem.reason === 'validation') return { kind: 'invalid', problem };
      if (problem.reason === 'illegal_state') return { kind: 'refused', problem };
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return { kind: 'kept' };
    } finally {
      setBusy(false);
    }
  };

  const changeLadder = (ladder: SanctionsLadder, draft: LadderDraft, reason: string) => {
    const body = ladderBody(draft, ladder, reason);
    return send(t('admin.sanctions.send_ladder'), body, (header) =>
      call(
        api.PUT('/admin/v1/sanctions/ladder', {
          params: { header: { ...header, 'if-match': ladderEtag(ladder) } },
          body,
        } as never),
      ),
    );
  };

  const createReason = (draft: ReasonDraft, reason: string) => {
    const body = reasonCreateBody(draft, reason);
    return send(t('admin.sanctions.send_new_reason'), body, (header) =>
      call(api.POST('/admin/v1/sanctions/reasons', { params: { header }, body } as never)),
    );
  };

  const changeReason = (stored: SanctionReason, draft: ReasonDraft, reason: string) => {
    const body = reasonPatchBody(draft, stored, reason);
    return send(t('admin.sanctions.send_reason_change'), body, (header) =>
      call(
        api.PATCH('/admin/v1/sanctions/reasons/{code}', {
          params: {
            path: { code: stored.code },
            header: { ...header, 'if-match': reasonEtag(stored) },
          },
          body,
        } as never),
      ),
    );
  };

  return { changeLadder, createReason, changeReason, busy };
};
