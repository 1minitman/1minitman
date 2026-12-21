import { Button, ConfirmDialog, Dialog, Field, Notice, Select, TextInput } from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  accountsOf,
  duplicateBody,
  duplicateReasons,
  EMPTY_DUPLICATE,
  memberIdOf,
  outcomesOffered,
  shortId,
  type DuplicateDraft,
} from '../lib/duplicates';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { memberDirectoryQuery } from './member-queries';
import { sanctionOptionsQuery } from './member360-queries';

// Resolve a duplicate account (MOD-05-ADM, P-0696; MOD-05 plan §4.1 rule 16, TRX-473). Opened from
// the Actions menu or from an identity link. First the two accounts, which one closes (always
// chosen by the admin, never preset), the outcome and, for a ban, its reason; then a confirm step
// naming both members by nickname and id, where the admin types the short id of the account that
// closes. A second admin approves ("Sent for approval"). The other account is looked up in the
// directory by its short id (`users.read`, the admin's scope; no `member.view` is written).

interface Account {
  id: string;
  nickname: string | null;
}

const named = (account: Account) =>
  `${account.nickname ?? t('admin.members.no_nickname')} · …${shortId(account.id)}`;

export function DuplicateDialog({
  self,
  open,
  initialOtherId,
  onOpenChange,
  onSent,
}: {
  /** The member whose record is open. */
  self: Account;
  open: boolean;
  /** The other account when opened from an identity link. */
  initialOtherId?: string;
  onOpenChange: (open: boolean) => void;
  /** The approval request made, shown by the page ("Sent for approval"). */
  onSent: (requests: SentRequest[]) => void;
}) {
  // Each opening starts from nothing (or the link's account): the page keys the dialog by opening.
  const [draft, setDraft] = useState<DuplicateDraft>({
    ...EMPTY_DUPLICATE,
    otherId: initialOtherId ?? '',
  });
  const [step, setStep] = useState<'choose' | 'confirm'>('choose');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | undefined>();
  const stepUp = useStepUp();
  const { holds } = useHolds();
  const key = useActionKey();
  const queryClient = useQueryClient();
  const set = (patch: Partial<DuplicateDraft>) => {
    setRefusal(undefined);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const otherId = memberIdOf(draft.otherId);
  const lookupId = otherId && otherId !== self.id.toLowerCase() ? otherId : undefined;
  const lookup = useQuery({
    ...memberDirectoryQuery({ q: shortId(lookupId ?? '') }),
    enabled: open && lookupId !== undefined,
  });
  const otherRow = lookupId ? lookup.data?.items.find((row) => row.id === lookupId) : undefined;
  const other: Account | undefined = otherRow
    ? { id: otherRow.id, nickname: otherRow.nickname }
    : undefined;

  const accounts = other ? accountsOf(self.id, draft) : undefined;
  // Banning needs users.ban itself: the sanction options answer to any sanction permission and
  // their allowed_actions follow the reason's category, not the admin (review of #697).
  const holdsBan = holds('users.ban');
  const options = useQuery({
    ...sanctionOptionsQuery(accounts?.closeId ?? ''),
    enabled: open && holdsBan && accounts !== undefined,
  });
  const noBanRights = !holdsBan || (options.isError && problemOf(options.error).status === 403);
  const offered = outcomesOffered(holdsBan && options.isSuccess);
  const reasons = duplicateReasons(options.data);
  // A choice the current accounts no longer allow (the close side changed) counts as none.
  const outcome = draft.outcome !== '' && offered.includes(draft.outcome) ? draft.outcome : '';
  const reasonCode = reasons.some((reason) => reason.code === draft.reasonCode)
    ? draft.reasonCode
    : '';
  const current: DuplicateDraft = { ...draft, outcome, reasonCode };
  const body = other ? duplicateBody(self.id, current) : undefined;

  const kept = accounts && other ? (accounts.keepId === other.id ? other : self) : undefined;
  const closed = accounts && other ? (accounts.closeId === other.id ? other : self) : undefined;

  const close = () => {
    if (busy) return;
    setStep('choose');
    onOpenChange(false);
  };

  const confirm = async (reason: string) => {
    if (!body) return;
    const sentBody = { ...body, reason };
    setBusy(true);
    try {
      const answer = (await stepUp.run(
        () =>
          key.run(sentBody, (header) =>
            call(
              api.POST('/admin/v1/members/duplicates/resolve', {
                params: { header },
                body: sentBody,
              } as never),
            ),
          ),
        t('admin.member_actions.action_resolve_duplicate'),
      )) as { approval_id?: string; expires_at?: string };
      if (answer.approval_id && answer.expires_at) {
        onSent([{ approval_id: answer.approval_id, expires_at: answer.expires_at }]);
      }
      setStep('choose');
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ['members', '360', self.id] });
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const found = problemOf(error);
        setStep('choose');
        setRefusal(
          found.status === 409 && found.reason === 'illegal_state'
            ? t('admin.duplicates.refused_state')
            : found.status === 404
              ? t('admin.duplicates.refused_not_found')
              : problemMessage(found),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  let lookupNote: string | undefined;
  if (draft.otherId.trim() !== '') {
    if (!otherId && draft.otherId.trim().length >= 36) lookupNote = t('admin.duplicates.bad_id');
    else if (!lookupId) lookupNote = t('admin.duplicates.same_account');
    else if (lookup.isError) lookupNote = problemMessage(problemOf(lookup.error));
    else if (lookup.isSuccess && !other) lookupNote = t('admin.duplicates.not_found');
  }

  return (
    <>
      <Dialog
        open={open && step === 'choose'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title={t('admin.member_actions.action_resolve_duplicate')}
        description={t('admin.duplicates.body')}
        closeLabel={t('admin.common.cancel')}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              {t('admin.common.cancel')}
            </Button>
            <Button
              disabled={!body || !other}
              onClick={() => setStep('confirm')}
              data-testid="duplicates.review"
            >
              {t('admin.duplicates.review')}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3" data-testid="duplicates.dialog">
          {refusal ? (
            <div data-testid="duplicates.refusal">
              <Notice tone="error" title={refusal} />
            </div>
          ) : null}
          <p className="text-body-sm" data-testid="duplicates.self">
            {t('admin.duplicates.this_account', { account: named(self) })}
          </p>
          <Field
            label={t('admin.duplicates.other_id')}
            hint={t('admin.duplicates.other_id_hint')}
            required
            requirement={t('admin.common.required')}
            {...(lookupNote ? { error: lookupNote } : {})}
          >
            {(control) => (
              <TextInput
                {...control}
                value={draft.otherId}
                maxLength={36}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => set({ otherId: event.target.value })}
                data-testid="duplicates.other_id"
              />
            )}
          </Field>
          {other ? (
            <p className="text-body-sm" data-testid="duplicates.other">
              {t('admin.duplicates.other_account', { account: named(other) })}
            </p>
          ) : null}
          <Field
            label={t('admin.duplicates.close')}
            required
            requirement={t('admin.common.required')}
          >
            {(control) => (
              <Select
                {...control}
                value={draft.close}
                disabled={!other}
                onChange={(event) => set({ close: event.target.value as DuplicateDraft['close'] })}
                data-testid="duplicates.close"
              >
                <option value="">{t('admin.member_actions.choose')}</option>
                <option value="this">
                  {t('admin.duplicates.close_this', { account: named(self) })}
                </option>
                {other ? (
                  <option value="other">
                    {t('admin.duplicates.close_other', { account: named(other) })}
                  </option>
                ) : null}
              </Select>
            )}
          </Field>
          <Field
            label={t('admin.duplicates.outcome')}
            required
            requirement={t('admin.common.required')}
            {...(noBanRights && accounts ? { hint: t('admin.duplicates.no_ban_rights') } : {})}
          >
            {(control) => (
              <Select
                {...control}
                value={outcome}
                disabled={!accounts}
                onChange={(event) =>
                  set({ outcome: event.target.value as DuplicateDraft['outcome'] })
                }
                data-testid="duplicates.outcome"
              >
                <option value="">{t('admin.member_actions.choose')}</option>
                {offered.map((item) => (
                  <option key={item} value={item}>
                    {t(`admin.duplicates.outcome_${item}` as MessageKey)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {accounts && options.isError && !noBanRights ? (
            <Notice tone="error" title={t('admin.member_actions.options_failed')} />
          ) : null}
          {outcome === 'ban_evasion' ? (
            <Field
              label={t('admin.member_actions.reason_code')}
              required
              requirement={t('admin.common.required')}
            >
              {(control) => (
                <Select
                  {...control}
                  value={reasonCode}
                  onChange={(event) => set({ reasonCode: event.target.value })}
                  data-testid="duplicates.reason_code"
                >
                  <option value="">{t('admin.member_actions.choose')}</option>
                  {reasons.map((reason) => (
                    <option key={reason.code} value={reason.code}>
                      {reason.code}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : outcome === 'innocent' ? (
            <p className="text-body-sm text-fg-2">{t('admin.duplicates.innocent_note')}</p>
          ) : null}
        </div>
      </Dialog>
      <ConfirmDialog
        open={open && step === 'confirm' && kept !== undefined && closed !== undefined}
        onOpenChange={(next) => {
          if (!next && !busy) setStep('choose');
        }}
        title={t('admin.duplicates.confirm_title')}
        description={
          <span className="flex flex-col gap-1" data-testid="duplicates.summary">
            <span data-testid="duplicates.summary_keep">
              {t('admin.duplicates.keep', {
                account: kept ? `${named(kept)} (${kept.id})` : '',
              })}
            </span>
            <span data-testid="duplicates.summary_close">
              {t(
                outcome === 'ban_evasion'
                  ? 'admin.duplicates.close_ban'
                  : 'admin.duplicates.close_innocent',
                { account: closed ? `${named(closed)} (${closed.id})` : '', code: reasonCode },
              )}
            </span>
          </span>
        }
        note={t('admin.rbac.approval_note')}
        destructive
        typedConfirmation={{
          label: t('admin.duplicates.type_short_id', { id: closed ? shortId(closed.id) : '' }),
          expected: closed ? shortId(closed.id) : '',
          lockedHint: t('admin.duplicates.type_locked'),
        }}
        reason={{
          label: t('admin.sessions.reason'),
          requirement: t('admin.sessions.reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{ confirm: t('admin.rbac.send_for_approval'), cancel: t('admin.duplicates.back') }}
        busy={busy}
        onConfirm={(reason) => void confirm(reason)}
      />
    </>
  );
}
