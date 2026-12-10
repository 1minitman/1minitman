import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey, type IdempotencyHeader } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import type { BuilderRequest, grantBody } from '../lib/rbac';
import type { SentRequest } from './rbac-ui';

// The A05 writes (MOD-01-ADM-03b). Every one needs `roles.manage` with "Confirm it's you" and
// becomes a request a second admin approves: the API answers 202 and nothing changes yet. A save
// that sends two requests (an edit of a role's details and its permissions, GAP-MOD01-40 point
// 2) asks once: the second runs inside the window the first opened.

export type RbacWrite =
  | BuilderRequest
  | { op: 'retire' | 'restore'; roleId: string; body: { reason: string } }
  | { op: 'grant'; body: ReturnType<typeof grantBody> }
  | { op: 'revoke'; grantId: string; body: { reason: string } }
  | { op: 'extend'; grantId: string; body: { expires_at: string; reason: string } };

/** "Needed to …" in the step-up dialog, per write. */
const STEP_UP: Record<RbacWrite['op'], MessageKey> = {
  create: 'admin.step_up.action_create_role',
  clone: 'admin.step_up.action_copy_role',
  update: 'admin.step_up.action_change_role',
  permissions: 'admin.step_up.action_change_role_permissions',
  retire: 'admin.step_up.action_retire_role',
  restore: 'admin.step_up.action_restore_role',
  grant: 'admin.step_up.action_grant_role',
  revoke: 'admin.step_up.action_revoke_grant',
  extend: 'admin.step_up.action_extend_grant',
};

const send = (write: RbacWrite, header: IdempotencyHeader): Promise<SentRequest> => {
  switch (write.op) {
    case 'create':
      return call(api.POST('/admin/v1/roles', { params: { header }, body: write.body }));
    case 'clone':
      return call(
        api.POST('/admin/v1/roles/{role_id}/clone', {
          params: { path: { role_id: write.sourceId }, header },
          body: write.body,
        }),
      );
    case 'update':
      return call(
        api.PATCH('/admin/v1/roles/{role_id}', {
          params: { path: { role_id: write.roleId }, header },
          body: write.body,
        }),
      );
    case 'permissions':
      return call(
        api.PUT('/admin/v1/roles/{role_id}/permissions', {
          params: { path: { role_id: write.roleId }, header },
          body: write.body,
        }),
      );
    case 'retire':
      return call(
        api.POST('/admin/v1/roles/{role_id}/retire', {
          params: { path: { role_id: write.roleId }, header },
          body: write.body,
        }),
      );
    case 'restore':
      return call(
        api.POST('/admin/v1/roles/{role_id}/restore', {
          params: { path: { role_id: write.roleId }, header },
          body: write.body,
        }),
      );
    case 'grant':
      return call(api.POST('/admin/v1/grants', { params: { header }, body: write.body }));
    case 'revoke':
      return call(
        api.POST('/admin/v1/grants/{grant_id}/revoke', {
          params: { path: { grant_id: write.grantId }, header },
          body: write.body,
        }),
      );
    case 'extend':
      return call(
        api.POST('/admin/v1/grants/{grant_id}/extend', {
          params: { path: { grant_id: write.grantId }, header },
          body: write.body,
        }),
      );
  }
};

/** What a send ended with: the requests accepted, and the refusal that stopped it, if any. */
export interface WriteResult {
  sent: SentRequest[];
  /** Unset when every request was accepted. */
  failure?: unknown;
  /** The admin closed "Confirm it's you": nothing more was sent, and the form stays as typed. */
  cancelled: boolean;
}

/**
 * Sends A05 writes one after another. A refusal stops the rest; the requests already accepted
 * stay accepted and are returned. Each write keeps its idempotency key while its last try got no
 * answer or asked for a fresh check, so sending again cannot make a second request.
 */
export const useRbacWrites = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keys] = useState(() => new Map<string, ActionKey>());
  return useMutation({
    mutationFn: async (writes: readonly RbacWrite[]): Promise<WriteResult> => {
      const sent: SentRequest[] = [];
      for (const [index, write] of writes.entries()) {
        const slot = `${index}:${write.op}`;
        const key = keys.get(slot) ?? createActionKey();
        keys.set(slot, key);
        try {
          const answer = await stepUp.run(
            () => key.run(write, (header) => send(write, header)),
            t(STEP_UP[write.op]),
          );
          sent.push({ approval_id: answer.approval_id, expires_at: answer.expires_at });
        } catch (failure) {
          return { sent, failure, cancelled: isStepUpCancelled(failure) };
        }
      }
      return { sent, cancelled: false };
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['rbac'] }),
  });
};

/**
 * The sentence for a refused write. A role at its holder limit names the limit and how many hold
 * it (the API's `limit` and `used`); a key or grant that exists already says which.
 */
export const refusalMessage = (failure: unknown, op: RbacWrite['op']) => {
  const problem = problemOf(failure);
  if (problem.reason === 'illegal_state' && problem.limit !== undefined) {
    return t('admin.grant.full_after', {
      limit: problem.limit,
      used: problem.used ?? problem.limit,
    });
  }
  if (problem.reason === 'duplicate') {
    if (op === 'create' || op === 'clone') return t('admin.builder.error_key_used');
    if (op === 'grant') return t('admin.grant.duplicate');
  }
  return problemMessage(problem);
};
