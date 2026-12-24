import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { memberLabel, type AdminGroupMember } from '../lib/group-detail';
import type { AdminGroupRow } from '../lib/groups';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// A18's detail writes on members (MOD-12-ADM-02, P-0896; TRX-369, TRX-671): transfer the group
// to an active admin (`POST /groups/{id}/transfer`; the old owner becomes an admin, one owner
// holds) and remove a member (`POST /groups/{id}/members/{userId}/remove`), each with the admin's
// reason and an Idempotency-Key, through step-up when the API asks. Refusals said plainly: the
// chosen admin no longer an admin (409 `group_role_required`), the owner never removed (409
// `owner_cannot_leave`), a group outside the scope (404); the detail reads again after each.

export type MemberAction = 'transfer' | 'remove-member';

export const MEMBER_ACTION_LABEL: Record<MemberAction, MessageKey> = {
  transfer: 'admin.groups.transfer',
  'remove-member': 'admin.groups.remove_member',
};

const REFUSAL: Record<string, MessageKey> = {
  group_role_required: 'admin.groups.refused_not_admin',
  owner_cannot_leave: 'admin.groups.refused_owner',
  not_found: 'admin.groups.refused_scope',
  illegal_state: 'admin.groups.refused_state',
};

export const useGroupMemberActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['engagement', 'groups'] });

  const run = async (
    action: MemberAction,
    group: Pick<AdminGroupRow, 'id' | 'name'>,
    member: AdminGroupMember,
    reason: string,
  ) => {
    const key = createActionKey();
    setBusy(true);
    try {
      await stepUp.run(
        () =>
          key.run({ action, group: group.id, member: member.user_id, reason }, (header) =>
            call(
              action === 'transfer'
                ? api.POST('/admin/v1/groups/{id}/transfer', {
                    params: { path: { id: group.id }, header },
                    body: { reason, user_id: member.user_id },
                  } as never)
                : api.POST('/admin/v1/groups/{id}/members/{userId}/remove', {
                    params: { path: { id: group.id, userId: member.user_id }, header },
                    body: { reason },
                  } as never),
            ),
          ),
        t(MEMBER_ACTION_LABEL[action]),
      );
      await refresh();
      toast.show({
        tone: 'success',
        message: t(
          action === 'transfer' ? 'admin.groups.done_transfer' : 'admin.groups.done_remove_member',
          { name: group.name, member: memberLabel(member) },
        ),
      });
      return 'done' as const;
    } catch (error) {
      if (isStepUpCancelled(error)) return 'cancelled' as const;
      const problem = problemOf(error);
      const known = problem.reason ? REFUSAL[problem.reason] : undefined;
      toast.show({ tone: 'error', message: known ? t(known) : problemMessage(problem) });
      if (known) await refresh();
      return 'refused' as const;
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
};
