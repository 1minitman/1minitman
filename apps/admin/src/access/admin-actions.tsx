import { Button, ConfirmDialog, Field, TextInput, useToast } from '@1minitman/ui-web';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import {
  adminActions,
  adminRefusalKey,
  namesBody,
  namesErrors,
  type AdminOp,
  type NamesDraft,
  type NamesField,
  type inviteBody,
} from '../lib/admin-writes';
import type { AdminDetail } from '../lib/admins';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey, type IdempotencyHeader } from '../lib/idempotency';
import {
  anyFieldError,
  call,
  fieldErrorsOf,
  problemMessage,
  problemOf,
  type ApiProblem,
} from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { useHolds } from './rbac-queries';
import type { SentRequest } from './rbac-ui';

// The A08 writes (MOD-01-ADM-06b). Each needs "Confirm it's you" and an idempotency key. Every
// one but a plain unlock is a request a second admin approves (rule 7): the API answers 202 and
// nothing changes yet. An unlock is done at once (200), unless a security incident linked to the
// lock is open: then it is a request too (rule 44). Nobody acts on their own account (rule 42).

type Reason = { reason: string };
export type AdminWrite =
  | { op: 'invite'; body: ReturnType<typeof inviteBody> }
  | { op: 'update'; adminId: string; body: ReturnType<typeof namesBody> }
  | { op: Exclude<AdminOp, 'update'>; adminId: string; body: Reason };

/** "Needed to …" in the step-up dialog, per write. */
const STEP_UP: Record<AdminWrite['op'], MessageKey> = {
  invite: 'admin.step_up.action_invite_admin',
  update: 'admin.step_up.action_change_admin_names',
  resend: 'admin.step_up.action_resend_invite',
  suspend: 'admin.step_up.action_suspend_admin',
  reactivate: 'admin.step_up.action_reactivate_admin',
  deactivate: 'admin.step_up.action_deactivate_admin',
  reset_mfa: 'admin.step_up.action_reset_admin_mfa',
  unlock: 'admin.step_up.action_unlock_admin',
};

const PATH = {
  resend: '/admin/v1/admins/{admin_id}/resend-invite',
  suspend: '/admin/v1/admins/{admin_id}/suspend',
  reactivate: '/admin/v1/admins/{admin_id}/reactivate',
  deactivate: '/admin/v1/admins/{admin_id}/deactivate',
  reset_mfa: '/admin/v1/admins/{admin_id}/reset-mfa',
} as const;

/** What a write ended with: a request sent for approval, or an unlock done at once. */
export type WriteOutcome = { sent: SentRequest } | { unlocked: true };

const send = async (write: AdminWrite, header: IdempotencyHeader): Promise<WriteOutcome> => {
  switch (write.op) {
    case 'invite':
      return {
        sent: await call(
          api.POST('/admin/v1/admins/invite', { params: { header }, body: write.body }),
        ),
      };
    case 'update':
      return {
        sent: await call(
          api.PATCH('/admin/v1/admins/{admin_id}', {
            params: { path: { admin_id: write.adminId }, header },
            body: write.body,
          }),
        ),
      };
    case 'unlock': {
      const answer = await call(
        api.POST('/admin/v1/admins/{admin_id}/unlock', {
          params: { path: { admin_id: write.adminId }, header },
          body: write.body,
        }),
      );
      return 'approval_id' in answer ? { sent: answer } : { unlocked: true };
    }
    default:
      return {
        sent: await call(
          api.POST(PATH[write.op], {
            params: { path: { admin_id: write.adminId }, header },
            body: write.body,
          }),
        ),
      };
  }
};

/**
 * The key holder of each write: one per kind of write and admin acted on, so a write left open on
 * one admin keeps its key while another admin is acted on, and its retry is still the same request.
 */
export const createWriteKeys = (newKey: () => ActionKey = () => createActionKey()) => {
  const keys = new Map<string, ActionKey>();
  return (write: AdminWrite): ActionKey => {
    const slot = 'adminId' in write ? `${write.op}:${write.adminId}` : write.op;
    const key = keys.get(slot) ?? newKey();
    keys.set(slot, key);
    return key;
  };
};

/**
 * Sends one A08 write. Each kind of write keeps its key while its last try got no answer or asked
 * for a fresh check, so sending again cannot make a second request.
 */
export const useAdminWrite = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createWriteKeys());
  return useMutation({
    mutationFn: (write: AdminWrite): Promise<WriteOutcome> => {
      const key = keyFor(write);
      return stepUp.run(
        () => key.run(write, (header) => send(write, header)),
        t(STEP_UP[write.op]),
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['admins'] }),
  });
};

/** The sentence for a refused write: the page's own, or the shared one. */
export const adminRefusal = (failure: unknown, op: AdminWrite['op']) => {
  const problem = problemOf(failure);
  // A role at its holder limit names the limit, as "Grant a role" does (rule 27).
  if (op === 'invite' && problem.reason === 'illegal_state' && problem.limit !== undefined) {
    return t('admin.grant.full_after', {
      limit: problem.limit,
      used: problem.used ?? problem.limit,
    });
  }
  const key = adminRefusalKey(problem, op);
  return key ? t(key) : problemMessage(problem);
};

const LABEL: Record<AdminOp, MessageKey> = {
  update: 'admin.admins.action_update',
  resend: 'admin.admins.action_resend',
  suspend: 'admin.admins.action_suspend',
  reactivate: 'admin.admins.action_reactivate',
  deactivate: 'admin.admins.action_deactivate',
  reset_mfa: 'admin.admins.action_reset_mfa',
  unlock: 'admin.admins.action_unlock',
};
const DESTRUCTIVE: ReadonlySet<AdminOp> = new Set(['suspend', 'deactivate', 'reset_mfa']);

type DialogField = 'full_name' | 'display_name' | 'reason';
const FIELD_LABEL: Record<DialogField, MessageKey> = {
  full_name: 'admin.admins.fact_full_name',
  display_name: 'admin.admins.fact_display_name',
  reason: 'admin.sessions.reason',
};

/**
 * P-1021 (X8): the fields a 422 `validation` refused in an A08 dialog, or none when the refusal is
 * not about its fields (then the dialog closes and says so, as before).
 */
const dialogFieldErrors = (
  failure: unknown,
  fields: readonly DialogField[],
  reasonLabel: MessageKey = FIELD_LABEL.reason,
) => {
  const problem: ApiProblem = problemOf(failure);
  const paths = Object.fromEntries(fields.map((field) => [field, field]));
  const found = fieldErrorsOf<DialogField>(problem, paths, (field) =>
    t(field === 'reason' ? reasonLabel : FIELD_LABEL[field]),
  );
  return anyFieldError(found) ? found : undefined;
};

/**
 * P-1021 (X8): the API's refusal of the reason. The reason box belongs to the shared dialog, so the
 * sentence stands just above it, named for it.
 */
const ReasonRefused = ({ text }: { text: string | undefined }) =>
  text ? (
    <p
      role="alert"
      className="text-body-sm font-bold text-error"
      data-testid="admin.reason_refused"
    >
      {text}
    </p>
  ) : null;

/** The actions of an admin's page, each opening its dialog; none on your own account. */
export function AdminActions({
  admin,
  onSent,
}: {
  admin: AdminDetail;
  onSent: (sent: SentRequest) => void;
}) {
  const { me, holds } = useHolds();
  const [open, setOpen] = useState<AdminOp>();
  const ops = adminActions(admin, {
    meId: me?.admin.id,
    canManage: holds('admins.manage'),
    canUnlock: holds('admins.unlock'),
  });
  if (ops.length === 0) return null;
  return (
    <>
      <div className="flex flex-wrap gap-2" data-testid="admin.actions">
        {ops.map((op) => (
          <Button
            key={op}
            variant={op === 'deactivate' ? 'destructive' : 'secondary'}
            onClick={() => setOpen(op)}
            data-testid={`admin.action.${op}`}
          >
            {t(LABEL[op])}
          </Button>
        ))}
      </div>
      {open === 'update' ? (
        <NamesDialog admin={admin} onClose={() => setOpen(undefined)} onSent={onSent} />
      ) : (
        <ActionDialog admin={admin} op={open} onClose={() => setOpen(undefined)} onSent={onSent} />
      )}
    </>
  );
}

const reasonOf = (label: MessageKey = 'admin.sessions.reason') => ({
  label: t(label),
  requirement: t('admin.sessions.reason_requirement'),
  minLength: LIMITS.reason.min,
  maxLength: LIMITS.reason.max,
  tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
  tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
});

/** The sentence under each action's title, and the note on who decides it. */
const DIALOG: Record<
  Exclude<AdminOp, 'update'>,
  { title: MessageKey; body: MessageKey; note: MessageKey; reason?: MessageKey }
> = {
  resend: {
    title: 'admin.admins.resend_title',
    body: 'admin.admins.resend_body',
    note: 'admin.rbac.approval_note',
  },
  suspend: {
    title: 'admin.admins.suspend_title',
    body: 'admin.admins.suspend_body',
    note: 'admin.rbac.approval_note',
  },
  reactivate: {
    title: 'admin.admins.reactivate_title',
    body: 'admin.admins.reactivate_body',
    note: 'admin.rbac.approval_note',
  },
  deactivate: {
    title: 'admin.admins.deactivate_title',
    body: 'admin.admins.deactivate_body',
    note: 'admin.rbac.approval_note',
  },
  reset_mfa: {
    title: 'admin.admins.reset_mfa_title',
    body: 'admin.admins.reset_mfa_body',
    note: 'admin.admins.reset_mfa_note',
    reason: 'admin.admins.reset_mfa_reason',
  },
  unlock: {
    title: 'admin.admins.unlock_title',
    body: 'admin.admins.unlock_body',
    note: 'admin.admins.unlock_note',
  },
};

/** A reason, then the request (or, for a plain unlock, the change itself). */
function ActionDialog({
  admin,
  op,
  onClose,
  onSent,
}: {
  admin: AdminDetail;
  op: Exclude<AdminOp, 'update'> | undefined;
  onClose: () => void;
  onSent: (sent: SentRequest) => void;
}) {
  const write = useAdminWrite();
  const toast = useToast();
  const [refused, setRefused] = useState<Partial<Record<DialogField, string>>>();
  const copy = op ? DIALOG[op] : undefined;
  const viaApproval = op !== 'unlock' || admin.lock.incident_open;
  const values = { name: admin.display_name };
  const close = () => {
    setRefused(undefined);
    onClose();
  };
  return (
    <ConfirmDialog
      open={op !== undefined}
      onOpenChange={(next) => {
        if (!next && !write.isPending) close();
      }}
      title={copy ? t(copy.title, values) : ''}
      description={copy ? t(copy.body, values) : ''}
      note={
        copy
          ? t(op === 'unlock' && !viaApproval ? 'admin.admins.unlock_now_note' : copy.note)
          : undefined
      }
      destructive={op !== undefined && DESTRUCTIVE.has(op)}
      reason={reasonOf(copy?.reason)}
      labels={{
        confirm: t(viaApproval ? 'admin.rbac.send_for_approval' : 'admin.admins.unlock_confirm'),
        cancel: t('admin.common.cancel'),
      }}
      busy={write.isPending}
      onConfirm={(reason) => {
        if (!op) return;
        setRefused(undefined);
        write.mutate(
          { op, adminId: admin.id, body: { reason: reason.trim() } },
          {
            onSuccess: (outcome) => {
              close();
              if ('sent' in outcome) onSent(outcome.sent);
              else toast.show({ tone: 'success', message: t('admin.admins.unlocked', values) });
            },
            onError: (failure) => {
              if (isStepUpCancelled(failure)) return;
              // P-1021 (X8): a refused reason keeps the dialog open with what was typed.
              const fields = dialogFieldErrors(failure, ['reason'], copy?.reason);
              if (fields) {
                setRefused(fields);
                return;
              }
              close();
              toast.show({ tone: 'error', message: adminRefusal(failure, op) });
            },
          },
        );
      }}
    >
      <ReasonRefused text={refused?.reason} />
    </ConfirmDialog>
  );
}

const NAME_FIELD: Record<Exclude<NamesField, 'names'>, string> = {
  full_name: 'an-full',
  display_name: 'an-display',
};

/** "Change names": either name or both, with a reason; a request for a second admin. */
function NamesDialog({
  admin,
  onClose,
  onSent,
}: {
  admin: AdminDetail;
  onClose: () => void;
  onSent: (sent: SentRequest) => void;
}) {
  const write = useAdminWrite();
  const toast = useToast();
  const [draft, setDraft] = useState<NamesDraft>({
    fullName: admin.full_name,
    displayName: admin.display_name,
  });
  const [tried, setTried] = useState(false);
  const [refused, setRefused] = useState<Partial<Record<DialogField, string>>>({});
  const errors = namesErrors(draft, admin);
  const errorOf = (field: NamesField) => {
    const found = errors.find((error) => error.field === field);
    if (tried && found) return t(found.message);
    return field === 'names' ? undefined : refused[field];
  };
  const change = (next: NamesDraft) => {
    setRefused({});
    setDraft(next);
  };
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next && !write.isPending) onClose();
      }}
      title={t('admin.admins.update_title', { name: admin.display_name })}
      description={t('admin.admins.update_body')}
      note={t('admin.rbac.approval_note')}
      reason={reasonOf()}
      labels={{ confirm: t('admin.rbac.send_for_approval'), cancel: t('admin.common.cancel') }}
      busy={write.isPending}
      onConfirm={(reason) => {
        setTried(true);
        setRefused({});
        if (errors.length > 0) return;
        write.mutate(
          { op: 'update', adminId: admin.id, body: namesBody(draft, admin, reason) },
          {
            onSuccess: (outcome) => {
              onClose();
              if ('sent' in outcome) onSent(outcome.sent);
            },
            onError: (failure) => {
              if (isStepUpCancelled(failure)) return;
              // P-1021 (X8): a refused name or reason keeps the dialog open with what was typed.
              const fields = dialogFieldErrors(failure, ['full_name', 'display_name', 'reason']);
              if (fields) {
                setRefused(fields);
                return;
              }
              onClose();
              toast.show({ tone: 'error', message: adminRefusal(failure, 'update') });
            },
          },
        );
      }}
    >
      <Field
        id={NAME_FIELD.full_name}
        label={t('admin.admins.fact_full_name')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('full_name')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.fullName}
            autoComplete="off"
            onChange={(event) => change({ ...draft, fullName: event.target.value })}
            data-testid="admin.names.full"
          />
        )}
      </Field>
      <Field
        id={NAME_FIELD.display_name}
        label={t('admin.admins.fact_display_name')}
        requirement={t('admin.common.required')}
        required
        hint={t('admin.admins.display_name_hint')}
        error={errorOf('display_name') ?? errorOf('names')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.displayName}
            autoComplete="off"
            onChange={(event) => change({ ...draft, displayName: event.target.value })}
            data-testid="admin.names.display"
          />
        )}
      </Field>
      <ReasonRefused text={refused.reason} />
    </ConfirmDialog>
  );
}
