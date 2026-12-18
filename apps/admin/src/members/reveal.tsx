import { ConfirmDialog, MaskedValue, useToast } from '@1minitman/ui-web';
import { useEffect, useState } from 'react';
import { useStepUp, isStepUpCancelled } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { revealValue, secondsLeft, type Revealed, type RevealTarget } from '../lib/member360';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';

// The A10 reveal (MOD-05-ADM-02, P-0689; rule 3; ADM A10): a masked value opens a reason dialog,
// then step-up when the API asks for a fresh check, then shows the value until `reveal_until`
// with the seconds left, and masks it again. The value lives in this component's state only:
// never in a query or mutation cache, never stored, never logged. The request carries no
// Idempotency-Key (the API keeps no value for a replay).

interface Asking {
  key: string;
  target: RevealTarget;
  rowId?: string;
  label: string;
}

export const useRevealer = (memberId: string) => {
  const stepUp = useStepUp();
  const toast = useToast();
  const [shown, setShown] = useState<Record<string, Revealed>>({});
  const [asking, setAsking] = useState<Asking | undefined>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // One tick a second while anything is shown; a value whose window has closed is dropped.
  const live = Object.keys(shown).length > 0;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      setShown((current) => {
        const kept = Object.entries(current).filter(([, item]) => secondsLeft(item.until, at) > 0);
        return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [live]);

  const confirm = async (reason: string) => {
    if (!asking) return;
    setBusy(true);
    try {
      const revealed = await stepUp.run(
        () =>
          revealValue(
            (body) =>
              call(
                api.POST('/admin/v1/members/{id}/pii/reveal', {
                  params: { path: { id: memberId } },
                  body,
                }),
              ),
            asking.target,
            asking.rowId,
            reason,
          ),
        t('admin.member360.reveal_step_up'),
      );
      setShown((current) => ({ ...current, [asking.key]: revealed }));
      setNow(Date.now());
      setAsking(undefined);
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        toast.show({
          tone: 'error',
          message:
            problem.status === 404
              ? t('admin.member360.reveal_unavailable')
              : problemMessage(problem),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const dialog = (
    <ConfirmDialog
      open={asking !== undefined}
      onOpenChange={(open) => {
        if (!open && !busy) setAsking(undefined);
      }}
      title={t('admin.member360.reveal_title', { field: asking?.label ?? '' })}
      description={t('admin.member360.reveal_body')}
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{ confirm: t('admin.member360.reveal_confirm'), cancel: t('admin.common.cancel') }}
      busy={busy}
      onConfirm={(reason) => void confirm(reason)}
    />
  );

  return {
    dialog,
    /** The masked value with its Reveal control, or the revealed value and the seconds left. */
    control: ({
      revealKey,
      masked,
      target,
      rowId,
      label,
      canReveal,
    }: {
      revealKey: string;
      masked: string;
      target: RevealTarget;
      rowId?: string;
      label: string;
      canReveal: boolean;
    }) => {
      const item = shown[revealKey];
      const left = item ? secondsLeft(item.until, now) : 0;
      return (
        <span data-testid="member360.masked" data-field={target.field}>
          <MaskedValue
            masked={masked}
            {...(item && left > 0 ? { revealed: item.value ?? '—' } : {})}
            canReveal={canReveal}
            onReveal={() =>
              setAsking({ key: revealKey, target, ...(rowId ? { rowId } : {}), label })
            }
            labels={{
              reveal: t('admin.member360.reveal'),
              revealInContext: t('admin.member360.reveal_field', { field: label }),
              revealedNote: t('admin.member360.revealed_note', { seconds: left }),
              noPermission: t('admin.member360.reveal_no_permission'),
            }}
          />
        </span>
      );
    },
  };
};
