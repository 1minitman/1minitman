import { Button, Dialog, Field, Notice, TextInput, resolveDateRange } from '@1minitman/ui-web';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import {
  verifyBody,
  verifyErrors,
  verifyRefusal,
  type VerifyDraft,
  type VerifyField,
} from '../lib/audit';
import { t, type MessageKey } from '../lib/i18n';
import { createActionKey, type ActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// "Verify range now" ([ADM A07], TRX-181; MOD-01-ADM-followup-verify-range-now): a super admin
// picks a few whole days and files one check of them with `POST /audit/chain-runs`. The API asks
// for no reason, approval or "Confirm it's you"; the request is audited as
// `audit.chain.verify_request`. The run itself shows on the tamper check page as the latest range
// check, which reads it again until it is done.

/** Today in a time zone, as `YYYY-MM-DD`. */
const todayIn = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date());

const FIELD_ID: Record<VerifyField, string> = {
  from: 'chain-verify-from',
  to: 'chain-verify-to',
};

/** Files the check, with one key while it is the same request. */
const useRequestCheck = (onFiled: () => void) => {
  const queryClient = useQueryClient();
  const [key] = useState<ActionKey>(() => createActionKey());
  return useMutation({
    mutationFn: (body: ReturnType<typeof verifyBody>) =>
      key.run(body, (header) =>
        call(api.POST('/admin/v1/audit/chain-runs', { params: { header }, body })),
      ),
    onSuccess: () => {
      onFiled();
      return queryClient.invalidateQueries({ queryKey: ['audit', 'chain'] });
    },
  });
};

const refusalText = (failure: unknown) => {
  const problem = problemOf(failure);
  return verifyRefusal(problem) ?? problemMessage(problem);
};

/**
 * "Verify range now" and its dialog. `onFiled` runs once the API has taken the request, so the
 * page can wait for the run.
 */
export function VerifyRangeButton({
  timeZone,
  onFiled,
}: {
  timeZone: string;
  onFiled: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        onClick={() => setOpen(true)}
        data-testid="chain.verify"
      >
        {t('admin.audit.verify_open')}
      </Button>
      {open ? (
        <VerifyDialog timeZone={timeZone} onFiled={onFiled} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function VerifyDialog({
  timeZone,
  onFiled,
  onClose,
}: {
  timeZone: string;
  onFiled: () => void;
  onClose: () => void;
}) {
  const today = todayIn(timeZone);
  const [draft, setDraft] = useState<VerifyDraft>({ from: today, to: today });
  const [errors, setErrors] = useState<Partial<Record<VerifyField, MessageKey>>>({});
  const request = useRequestCheck(onFiled);
  const set = (key: VerifyField, value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));
  // The body sent for these days: a retry of the same days sends it again, so it keeps its
  // request key (the end is capped at the moment it was first sent).
  const [sent, setSent] = useState<{ days: string; body: ReturnType<typeof verifyBody> }>();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = verifyErrors(draft);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const days = `${draft.from}/${draft.to}`;
    if (sent?.days === days) {
      request.mutate(sent.body);
      return;
    }
    const now = new Date();
    const range = resolveDateRange(
      { preset: 'custom', from: draft.from, to: draft.to },
      now,
      timeZone,
    );
    const body = verifyBody(range, now);
    setSent({ days, body });
    request.mutate(body);
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('admin.audit.verify_title')}
      closeLabel={t('admin.common.close')}
      data-testid="chain.verify-dialog"
      footer={
        request.isSuccess ? (
          <Button variant="secondary" onClick={onClose} data-testid="chain.verify-close">
            {t('admin.common.close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('admin.common.cancel')}
            </Button>
            <Button
              type="submit"
              form="chain-verify-form"
              disabled={request.isPending}
              data-testid="chain.verify-start"
            >
              {t('admin.audit.verify_start')}
            </Button>
          </>
        )
      }
    >
      {request.isSuccess ? (
        <div data-testid="chain.verify-asked">
          <Notice live tone="success" title={t('admin.audit.verify_asked')}>
            {t('admin.audit.verify_asked_body')}
          </Notice>
        </div>
      ) : (
        <form id="chain-verify-form" noValidate onSubmit={submit} className="grid gap-4">
          <p className="text-body-sm text-fg-2">{t('admin.audit.verify_body')}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id={FIELD_ID.from}
              label={t('admin.audit.verify_from')}
              {...(errors.from ? { error: t(errors.from) } : {})}
            >
              {(control) => (
                <TextInput
                  {...control}
                  type="date"
                  value={draft.from}
                  max={today}
                  onChange={(event) => set('from', event.target.value)}
                  data-testid="chain.verify-from"
                />
              )}
            </Field>
            <Field
              id={FIELD_ID.to}
              label={t('admin.audit.verify_to')}
              {...(errors.to ? { error: t(errors.to) } : {})}
            >
              {(control) => (
                <TextInput
                  {...control}
                  type="date"
                  value={draft.to}
                  max={today}
                  onChange={(event) => set('to', event.target.value)}
                  data-testid="chain.verify-to"
                />
              )}
            </Field>
          </div>
          <p className="text-body-sm text-fg-2">{t('admin.audit.verify_hint')}</p>
          <p className="text-body-sm text-fg-2">{t('admin.audit.verify_recorded')}</p>
          {request.isError ? (
            <div data-testid="chain.verify-refusal">
              <Notice tone="error" title={refusalText(request.error)} />
            </div>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}
