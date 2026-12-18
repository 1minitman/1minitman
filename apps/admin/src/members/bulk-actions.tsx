import { Button, ConfirmDialog, useToast } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { SentNotices, useSent } from '../access/rbac-ui';
import { useStepUp, isStepUpCancelled } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { BULK_MAX } from '../lib/members';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';

// A09's bulk actions (MOD-05-ADM-01, P-0688): revoke the selected members' sessions
// (`sessions.revoke`) and export them (`users.export`, a second admin approves; the file comes
// through the A04 exports, the requester's only, for 24 hours). Each takes a reason, at most
// `admin.bulk_action_max` members and an Idempotency-Key; nothing is queued while offline.
// "Add to saved list" is not offered (GAP-MOD05-17: the contract defers member lists).

type Bulk = 'revoke' | 'export';

const reasonField = () => ({
  label: t('admin.sessions.reason'),
  requirement: t('admin.sessions.reason_requirement'),
  minLength: LIMITS.reason.min,
  maxLength: LIMITS.reason.max,
  tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
  tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
});

export function MemberBulkActions({
  selected,
  canRevoke,
  canExport,
  offline,
  onDone,
}: {
  selected: readonly string[];
  canRevoke: boolean;
  canExport: boolean;
  offline: boolean;
  onDone: () => void;
}) {
  const [open, setOpen] = useState<Bulk | undefined>();
  const toast = useToast();
  const stepUp = useStepUp();
  const revokeKey = useActionKey();
  const exportKey = useActionKey();
  const { sent, add } = useSent();
  const over = selected.length > BULK_MAX;

  const revoke = useMutation({
    mutationFn: (reason: string) => {
      const body = { member_ids: [...selected], reason };
      return revokeKey.run(body, (header) =>
        call(api.POST('/admin/v1/members/sessions/revoke', { params: { header }, body })),
      );
    },
  });
  const exportMembers = useMutation({
    mutationFn: (reason: string) => {
      const body = { member_ids: [...selected], reason };
      return stepUp.run(
        () =>
          exportKey.run(body, (header) =>
            call(api.POST('/admin/v1/members/exports', { params: { header }, body })),
          ),
        t('admin.members.export_step_up'),
      );
    },
  });

  const failed = (error: unknown) => {
    if (isStepUpCancelled(error)) return;
    toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
  };

  if (!canRevoke && !canExport) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3" data-testid="members.bulk">
      <span className="text-body-sm" role="status">
        {t('admin.members.selected', { count: selected.length, max: BULK_MAX })}
      </span>
      {canRevoke ? (
        <Button
          variant="secondary"
          size="compact"
          disabled={selected.length === 0 || over || offline}
          onClick={() => setOpen('revoke')}
          data-testid="members.bulk-revoke"
        >
          {t('admin.members.revoke_sessions')}
        </Button>
      ) : null}
      {canExport ? (
        <Button
          variant="secondary"
          size="compact"
          disabled={selected.length === 0 || over || offline}
          onClick={() => setOpen('export')}
          data-testid="members.bulk-export"
        >
          {t('admin.members.export_selected')}
        </Button>
      ) : null}
      {over ? (
        <span className="text-body-sm text-error" data-testid="members.bulk-over">
          {t('admin.members.too_many', { max: BULK_MAX })}
        </span>
      ) : null}
      <SentNotices sent={sent} />
      <ConfirmDialog
        open={open === 'revoke'}
        onOpenChange={(next) => {
          if (!next && !revoke.isPending) setOpen(undefined);
        }}
        title={t('admin.members.revoke_title', { count: selected.length })}
        description={t('admin.members.revoke_body')}
        destructive
        reason={reasonField()}
        labels={{
          confirm: t('admin.members.revoke_confirm', { count: selected.length }),
          cancel: t('admin.common.cancel'),
        }}
        busy={revoke.isPending}
        onConfirm={(reason) =>
          revoke.mutate(reason, {
            onSuccess: (result) => {
              setOpen(undefined);
              const done = result.results.filter((item) => item.outcome === 'revoked').length;
              toast.show({
                tone: 'success',
                message: t('admin.members.revoked', {
                  done,
                  missing: result.results.length - done,
                }),
              });
              onDone();
            },
            onError: failed,
          })
        }
      />
      <ConfirmDialog
        open={open === 'export'}
        onOpenChange={(next) => {
          if (!next && !exportMembers.isPending) setOpen(undefined);
        }}
        title={t('admin.members.export_title', { count: selected.length })}
        description={t('admin.members.export_body')}
        note={t('admin.rbac.approval_note')}
        reason={reasonField()}
        labels={{
          confirm: t('admin.rbac.send_for_approval'),
          cancel: t('admin.common.cancel'),
        }}
        busy={exportMembers.isPending}
        onConfirm={(reason) =>
          exportMembers.mutate(reason, {
            onSuccess: (accepted) => {
              setOpen(undefined);
              add([{ approval_id: accepted.approval_id, expires_at: accepted.expires_at }]);
              onDone();
            },
            onError: failed,
          })
        }
      />
    </div>
  );
}
