import { CASE_DECISIONS, CASE_KINDS, RESTRICTION_SCOPES } from '@1minitman/contracts';
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Notice,
  Select,
  TextArea,
  TextInput,
  useToast,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  NOTE_MAX,
  offeredDecisions,
  reasonsFor,
  TIMED_DECISIONS,
  type CaseDecision,
  type SafetyMacro,
} from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { anyFieldError, call, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import {
  emptySafetyMacroForm,
  MACRO_NAME_MAX,
  safetyMacroCreate,
  safetyMacroErrors,
  safetyMacroEtag,
  safetyMacroForm,
  safetyMacroPatch,
  type SafetyMacroField,
  type SafetyMacroForm,
} from '../lib/safety-macros';
import { caseReasonsQuery } from './case-queries';

// The safety macro editor (MOD-09-ADM, P-0790): a new macro or a change to one. The decision and
// reason come from P-0807's list (open to macros.manage, P-0819), so a macro can only name a reason
// that allows its decision. A change sends only what changed, with `If-Match`; one changed
// meanwhile is refused (412) and the editor offers the latest. A name in use is 409 `duplicate`.
// A delete is confirmed first; a macro a decision already used is kept and deactivated instead.

const FIELD_ERROR: Record<SafetyMacroField, MessageKey> = {
  name: 'admin.safety_macros.error_name',
  decision: 'admin.safety_macros.error_decision',
  reason_code: 'admin.safety_macros.error_reason_code',
  member_message_key: 'admin.safety_macros.error_member_message_key',
  duration: 'admin.case_decide.duration_invalid',
  note: 'admin.safety_macros.error_note',
  reason: 'admin.safety_macros.error_reason',
};

// P-1021 (X8): the API's body fields, by the form field each is typed in, and each field's name.
const SERVER_FIELDS: Readonly<Record<string, SafetyMacroField>> = {
  name: 'name',
  decision: 'decision',
  reason_code: 'reason_code',
  member_message_key: 'member_message_key',
  duration_hours: 'duration',
  note_template: 'note',
  reason: 'reason',
};
const FIELD_LABEL: Record<SafetyMacroField, MessageKey> = {
  name: 'admin.safety_macros.name',
  decision: 'admin.case_decide.decision',
  reason_code: 'admin.case_decide.reason_code',
  member_message_key: 'admin.safety_macros.member_message_key',
  duration: 'admin.case_decide.duration',
  note: 'admin.safety_macros.note_template',
  reason: 'admin.safety_macros.reason',
};

export function SafetyMacroEditor({
  macro,
  onSaved,
  onDeleted,
  onClose,
  onReload,
}: {
  macro: SafetyMacro | undefined;
  onSaved: (saved: SafetyMacro) => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
  onClose: () => void;
  onReload: () => Promise<void> | void;
}) {
  const toast = useToast();
  const stepUp = useStepUp();
  const createKey = useActionKey();
  const patchKey = useActionKey();
  const deleteKey = useActionKey();
  const reasonsQuery = useQuery(caseReasonsQuery());
  const [form, setForm] = useState<SafetyMacroForm>(() =>
    macro ? safetyMacroForm(macro) : emptySafetyMacroForm(),
  );
  const [shown, setShown] = useState<SafetyMacroField[]>([]);
  const [duplicate, setDuplicate] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<'save' | 'delete' | undefined>();
  const [confirming, setConfirming] = useState(false);
  // P-1021 (X8): the fields the API refused (422 `validation`), under each until the form changes.
  const [server, setServer] = useState<Partial<Record<SafetyMacroField, string>>>({});

  if (reasonsQuery.isPending) return <Loading />;
  if (reasonsQuery.isError) {
    return (
      <LoadFailed
        title={t('admin.case_decide.reasons_failed')}
        error={reasonsQuery.error}
        onRetry={() => void reasonsQuery.refetch()}
      />
    );
  }
  const reasons = reasonsQuery.data.items;
  const patch = macro ? safetyMacroPatch(macro, form) : null;
  const unchanged = macro !== undefined && patch === null;
  const errors = safetyMacroErrors(form, reasons);
  const decision = form.decision;

  const set = (next: Partial<SafetyMacroForm>) => {
    setServer({});
    setForm((current) => ({ ...current, ...next }));
  };
  const errorOf = (field: SafetyMacroField) =>
    field === 'name' && duplicate
      ? t('admin.safety_macros.error_duplicate')
      : shown.includes(field) && errors.includes(field)
        ? t(FIELD_ERROR[field])
        : server[field];

  const fail = (error: unknown) => {
    if (isStepUpCancelled(error)) return;
    const problem = problemOf(error);
    if (problem.reason === 'precondition_failed') {
      setStale(true);
      return;
    }
    if (problem.reason === 'duplicate') {
      setDuplicate(true);
      return;
    }
    // P-1021 (X8): a refused field is said under it, and the form keeps what was typed.
    const fields = fieldErrorsOf(problem, SERVER_FIELDS, (field) => t(FIELD_LABEL[field]));
    if (anyFieldError(fields)) {
      setServer(fields);
      return;
    }
    toast.show({ tone: 'error', message: problemMessage(problem) });
  };

  const save = async () => {
    setShown(errors);
    setDuplicate(false);
    setServer({});
    if (errors.length > 0 || unchanged) return;
    setBusy('save');
    try {
      let saved: SafetyMacro | undefined;
      await stepUp.run(async () => {
        if (macro) {
          saved = (await patchKey.run(patch, (header) =>
            call(
              api.PATCH('/admin/v1/macros/{id}', {
                params: {
                  path: { id: macro.id },
                  header: { ...header, 'if-match': safetyMacroEtag(macro) },
                },
                body: patch,
              } as never),
            ),
          )) as SafetyMacro;
        } else {
          const body = safetyMacroCreate(form);
          saved = (await createKey.run(body, (header) =>
            call(api.POST('/admin/v1/macros', { params: { header }, body } as never)),
          )) as SafetyMacro;
        }
      }, t('admin.safety_macros.save'));
      if (saved) {
        toast.show({
          tone: 'success',
          message: t(macro ? 'admin.safety_macros.saved' : 'admin.safety_macros.created'),
        });
        await onSaved(saved);
      }
    } catch (error) {
      fail(error);
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async () => {
    if (!macro) return;
    const body = { reason: form.reason.trim() };
    setBusy('delete');
    try {
      await stepUp.run(
        () =>
          deleteKey.run(body, (header) =>
            call(
              api.DELETE('/admin/v1/macros/{id}', {
                params: { path: { id: macro.id }, header },
                body,
              } as never),
            ),
          ),
        t('admin.safety_macros.delete'),
      );
      setConfirming(false);
      toast.show({ tone: 'success', message: t('admin.safety_macros.deleted') });
      await onDeleted();
    } catch (error) {
      setConfirming(false);
      fail(error);
    } finally {
      setBusy(undefined);
    }
  };

  const askDelete = () => {
    if (errors.includes('reason')) {
      setShown(['reason']);
      return;
    }
    setConfirming(true);
  };

  return (
    <section
      aria-labelledby="safety-macro-editor"
      className="rounded-md border border-border p-4"
      data-testid="safety_macros.editor"
    >
      <h2 id="safety-macro-editor" className="mb-3 text-heading-sm font-bold">
        {macro
          ? t('admin.safety_macros.edit_title', { name: macro.name })
          : t('admin.safety_macros.new_title')}
      </h2>
      {stale ? (
        <div className="mb-3" data-testid="safety_macros.stale">
          <Notice live tone="warning" title={t('admin.safety_macros.stale')}>
            <Button variant="secondary" size="compact" onClick={() => void onReload()}>
              {t('admin.safety_macros.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        <Field label={t('admin.safety_macros.name')} required error={errorOf('name')}>
          {(control) => (
            <TextInput
              {...control}
              value={form.name}
              maxLength={MACRO_NAME_MAX}
              onChange={(event) => {
                set({ name: event.target.value });
                setDuplicate(false);
              }}
              data-testid="safety_macros.name"
            />
          )}
        </Field>
        <fieldset data-testid="safety_macros.kinds">
          <legend className="text-body-sm font-bold">{t('admin.safety_macros.kinds')}</legend>
          <p className="text-caption text-fg-2">{t('admin.safety_macros.kinds_hint')}</p>
          {CASE_KINDS.map((kind) => (
            <label key={kind} className="flex items-center gap-1 text-body-sm">
              <Checkbox
                checked={form.caseKinds.includes(kind)}
                onChange={(event) =>
                  set({
                    caseKinds: event.target.checked
                      ? CASE_KINDS.filter((k) => k === kind || form.caseKinds.includes(k))
                      : form.caseKinds.filter((k) => k !== kind),
                  })
                }
                data-testid={`safety_macros.kind-${kind}`}
              />
              {t(`admin.cases.kind_${kind}` as MessageKey)}
            </label>
          ))}
        </fieldset>
        <Field label={t('admin.case_decide.decision')} required error={errorOf('decision')}>
          {(control) => (
            <Select
              {...control}
              value={decision}
              onChange={(event) => {
                const next = event.target.value as CaseDecision | '';
                const keep = reasonsFor(reasons, next).some((r) => r.code === form.reasonCode);
                set({ decision: next, ...(keep ? {} : { reasonCode: '' }) });
              }}
              data-testid="safety_macros.decision"
            >
              <option value="">{t('admin.case_decide.choose')}</option>
              {offeredDecisions(reasons, CASE_DECISIONS).map((option) => (
                <option key={option} value={option}>
                  {t(`admin.case_decide.decision_${option}` as MessageKey)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label={t('admin.case_decide.reason_code')}
          required
          hint={decision === '' ? t('admin.case_decide.reason_code_hint') : undefined}
          error={errorOf('reason_code')}
        >
          {(control) => (
            <Select
              {...control}
              value={form.reasonCode}
              disabled={decision === ''}
              onChange={(event) => set({ reasonCode: event.target.value })}
              data-testid="safety_macros.reason_code"
            >
              <option value="">{t('admin.case_decide.choose')}</option>
              {reasonsFor(reasons, decision).map((reason) => (
                <option key={reason.code} value={reason.code}>
                  {reason.code}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label={t('admin.safety_macros.member_message_key')}
          requirement={t('admin.common.optional')}
          hint={t('admin.safety_macros.member_message_key_hint')}
          error={errorOf('member_message_key')}
        >
          {(control) => (
            <TextInput
              {...control}
              value={form.memberMessageKey}
              maxLength={100}
              onChange={(event) => set({ memberMessageKey: event.target.value })}
              data-testid="safety_macros.member_message_key"
            />
          )}
        </Field>
        {decision !== '' && TIMED_DECISIONS.has(decision) ? (
          <Field
            label={t('admin.case_decide.duration')}
            requirement={t('admin.common.optional')}
            hint={t('admin.case_decide.duration_hint')}
            error={errorOf('duration')}
          >
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                value={form.durationHours}
                onChange={(event) => set({ durationHours: event.target.value })}
                data-testid="safety_macros.duration"
              />
            )}
          </Field>
        ) : null}
        {decision === 'restrict' ? (
          <fieldset data-testid="safety_macros.scope">
            <legend className="text-body-sm font-bold">{t('admin.case_decide.scope')}</legend>
            <p className="text-caption text-fg-2">{t('admin.case_decide.scope_hint')}</p>
            {RESTRICTION_SCOPES.map((scope) => (
              <label key={scope} className="flex items-center gap-1 text-body-sm">
                <Checkbox
                  checked={form.scope.includes(scope)}
                  onChange={(event) =>
                    set({
                      scope: event.target.checked
                        ? RESTRICTION_SCOPES.filter((s) => s === scope || form.scope.includes(s))
                        : form.scope.filter((s) => s !== scope),
                    })
                  }
                  data-testid={`safety_macros.scope-${scope}`}
                />
                {t(`admin.case_decide.scope_${scope}` as MessageKey)}
              </label>
            ))}
          </fieldset>
        ) : null}
        <Field
          label={t('admin.safety_macros.note_template')}
          requirement={t('admin.common.optional')}
          hint={t('admin.safety_macros.note_template_hint', {
            nickname: '{nickname}',
            public_ref: '{public_ref}',
          })}
          counter={{ value: form.noteTemplate, max: NOTE_MAX }}
          error={errorOf('note')}
        >
          {(control) => (
            <TextArea
              {...control}
              rows={3}
              value={form.noteTemplate}
              onChange={(event) => set({ noteTemplate: event.target.value })}
              data-testid="safety_macros.note_template"
            />
          )}
        </Field>
        <label className="inline-flex items-center gap-1 text-body-sm">
          <Checkbox
            checked={form.active}
            onChange={(event) => set({ active: event.target.checked })}
            data-testid="safety_macros.active"
          />
          {t('admin.safety_macros.active_label')}
        </label>
        <Field
          label={t('admin.safety_macros.reason')}
          required
          hint={t('admin.safety_macros.reason_hint')}
          error={errorOf('reason')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.reason}
              maxLength={2000}
              rows={2}
              onChange={(event) => set({ reason: event.target.value })}
              data-testid="safety_macros.reason"
            />
          )}
        </Field>
        {unchanged ? (
          <p className="text-body-sm text-fg-2" data-testid="safety_macros.unchanged">
            {t('admin.safety_macros.unchanged')}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy !== undefined || unchanged}
            loading={busy === 'save'}
            onClick={() => void save()}
            data-testid="safety_macros.save"
          >
            {t(macro ? 'admin.safety_macros.save' : 'admin.safety_macros.create')}
          </Button>
          <Button variant="secondary" disabled={busy !== undefined} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          {macro ? (
            <Button
              variant="destructive-outline"
              disabled={busy !== undefined}
              onClick={askDelete}
              data-testid="safety_macros.delete"
            >
              {t('admin.safety_macros.delete')}
            </Button>
          ) : null}
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(next) => {
          if (!next && busy === undefined) setConfirming(false);
        }}
        title={t('admin.safety_macros.delete')}
        description={macro ? t('admin.safety_macros.delete_body', { name: macro.name }) : ''}
        destructive
        labels={{ confirm: t('admin.safety_macros.delete'), cancel: t('admin.common.cancel') }}
        busy={busy === 'delete'}
        onConfirm={() => void remove()}
      />
    </section>
  );
}
