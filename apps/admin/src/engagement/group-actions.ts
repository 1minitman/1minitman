import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import type { AdminGroupRow, GroupAction } from '../lib/groups';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// A18's list actions (MOD-12-ADM-01, P-0887; TRX-369): approve, pause, resume, remove, and keep a
// group while dismissing its reports, each with the admin's reason and an Idempotency-Key, through
// step-up when the API asks. A group whose state moved on (409 `not_pending`, `illegal_state`)
// refreshes the list and says so; one outside the admin's scope (404) says that.

const DONE: Record<GroupAction, MessageKey> = {
  approve: 'admin.groups.done_approve',
  pause: 'admin.groups.done_pause',
  resume: 'admin.groups.done_resume',
  remove: 'admin.groups.done_remove',
  'dismiss-reports': 'admin.groups.done_dismiss_reports',
};

export const ACTION_LABEL: Record<GroupAction, MessageKey> = {
  approve: 'admin.groups.approve',
  pause: 'admin.groups.pause',
  resume: 'admin.groups.resume',
  remove: 'admin.groups.remove',
  'dismiss-reports': 'admin.groups.dismiss_reports',
};

export const useGroupActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['engagement', 'groups'] });

  const run = async (action: GroupAction, item: AdminGroupRow, reason: string) => {
    const key = createActionKey();
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run({ action, group: item.id, reason }, (header) =>
            call(
              api.POST(
                `/admin/v1/groups/{id}/${action}` as '/admin/v1/groups/{id}/approve',
                {
                  params: { path: { id: item.id }, header },
                  body: { reason },
                } as never,
              ),
            ),
          ),
        t(ACTION_LABEL[action]),
      );
      await refresh();
      toast.show({ tone: 'success', message: t(DONE[action], { name: item.name }) });
      return 'done' as const;
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled' as const;
      const problem = problemOf(error);
      const moved = problem.reason === 'not_pending' || problem.reason === 'illegal_state';
      const message = moved
        ? t(
            action === 'dismiss-reports'
              ? 'admin.groups.refused_no_reports'
              : 'admin.groups.refused_state',
          )
        : problem.reason === 'not_found'
          ? t('admin.groups.refused_scope')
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
