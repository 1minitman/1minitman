import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import type { SpotlightAction, SpotlightTurn } from '../lib/spotlight';

// A24's Spotlight actions (MOD-07-ADM-02, P-0894; TRX-244): skip or cancel a scheduled turn, each
// with the admin's reason and an Idempotency-Key, through step-up when the API asks. A turn no
// longer scheduled (409 `illegal_state`) refreshes the list and says so; one outside the admin's
// scope (404) says that.

export const ACTION_LABEL: Record<SpotlightAction, MessageKey> = {
  skip: 'admin.spotlight.skip',
  cancel: 'admin.spotlight.cancel',
};

const DONE: Record<SpotlightAction, MessageKey> = {
  skip: 'admin.spotlight.done_skip',
  cancel: 'admin.spotlight.done_cancel',
};

export const spotlightListKey = ['engagement', 'spotlight'] as const;

export const useSpotlightActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: spotlightListKey });

  const run = async (action: SpotlightAction, turn: SpotlightTurn, reason: string) => {
    const key = createActionKey();
    const name = turn.nickname ?? t('admin.spotlight.no_nickname');
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run({ action, turn: turn.id, reason }, (header) =>
            call(
              api.POST(
                `/admin/v1/spotlight/{id}/${action}` as '/admin/v1/spotlight/{id}/skip',
                { params: { path: { id: turn.id }, header }, body: { reason } } as never,
              ),
            ),
          ),
        t(ACTION_LABEL[action]),
      );
      await refresh();
      toast.show({ tone: 'success', message: t(DONE[action], { name }) });
      return 'done' as const;
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled' as const;
      const problem = problemOf(error);
      const moved = problem.reason === 'illegal_state';
      const message = moved
        ? t('admin.spotlight.refused_state')
        : problem.reason === 'not_found'
          ? t('admin.spotlight.refused_scope')
          : problemMessage(problem);
      toast.show({ tone: 'error', message });
      if (moved || problem.reason === 'not_found') await refresh();
      return 'refused' as const;
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
};
