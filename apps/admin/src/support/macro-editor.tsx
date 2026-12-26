import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Notice,
  TextArea,
  TextInput,
  useToast,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import {
  MACRO_LOCALES,
  emptyMacroForm,
  macroCreate,
  macroEtag,
  macroForm,
  macroFormErrors,
  macroPatch,
  refusedLocales,
  type MacroField,
  type MacroForm,
  type MacroLocale,
  type SupportMacro,
} from '../lib/macros';
import { call, problemMessage, problemOf } from '../lib/problem';

// A27's macro editor (MOD-14-ADM, P-0742). A new macro, or a change to one: name, topic, active,
// the reply text in each locale (`en` required; `{nickname}` is the only placeholder, which the
// API checks), and a reason, which every write is audited with. A change sends only what changed,
// with `If-Match` from the macro's `updated_at`; one changed meanwhile is refused (412) and the
// editor offers the latest. A delete is confirmed first and carries the reason too.

const LOCALE_LABEL: Record<MacroLocale, MessageKey> = {
  en: 'admin.macros.locale_en',
  pcm: 'admin.macros.locale_pcm',
  fr: 'admin.macros.locale_fr',
};

const FIELD_ERROR: Record<MacroField, MessageKey> = {
  name: 'admin.macros.error_name',
  topic: 'admin.macros.error_topic',
  en: 'admin.macros.error_en',
  reason: 'admin.macros.error_reason',
};

export function MacroEditor({
  macro,
  onSaved,
  onDeleted,
  onClose,
  onReload,
}: {
  /** The macro to change, or undefined for a new one. */
  macro: SupportMacro | undefined;
  onSaved: (saved: SupportMacro) => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
  onClose: () => void;
  onReload: () => Promise<void> | void;
}) {
  const toast = useToast();
  const stepUp = useStepUp();
  const createKey = useActionKey();
  const editKey = useActionKey();
  const deleteKey = useActionKey();
  const [form, setForm] = useState<MacroForm>(() => (macro ? macroForm(macro) : emptyMacroForm()));
  const [shown, setShown] = useState<MacroField[]>([]);
  const [refused, setRefused] = useState<MacroLocale[]>([]);
  const [duplicate, setDuplicate] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<'save' | 'delete' | undefined>();
  const [confirming, setConfirming] = useState(false);
  const patch = macro ? macroPatch(macro, form) : null;
  const unchanged = macro !== undefined && patch === null;

  const set = (next: Partial<MacroForm>) => setForm((current) => ({ ...current, ...next }));
  const setText = (locale: MacroLocale, text: string) => {
    setForm((current) => ({ ...current, text: { ...current.text, [locale]: text } }));
    setRefused((list) => list.filter((item) => item !== locale));
  };
  const errorOf = (field: MacroField) =>
    field === 'name' && duplicate
      ? t('admin.macros.error_duplicate')
      : // Shown after a press of Save or Delete, and only while the field is still wrong.
        shown.includes(field) && macroFormErrors(form).includes(field)
        ? t(FIELD_ERROR[field])
        : undefined;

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
    if (problem.reason === 'validation') {
      const locales = refusedLocales(problem.errors);
      if (locales.length > 0) {
        setRefused(locales);
        return;
      }
    }
    toast.show({ tone: 'error', message: problemMessage(problem) });
  };

  const save = async () => {
    const errors = macroFormErrors(form);
    setShown(errors);
    setDuplicate(false);
    if (errors.length > 0 || unchanged) return;
    setBusy('save');
    try {
      let saved: SupportMacro | undefined;
      await stepUp.run(async () => {
        if (macro) {
          // The key goes with this edit of this version (P-0994): a retry is answered once.
          const ifMatch = macroEtag(macro.updated_at);
          saved = (await editKey.run({ ifMatch, patch }, (header) =>
            call(
              api.PATCH('/admin/v1/support/macros/{id}', {
                params: { path: { id: macro.id }, header: { ...header, 'if-match': ifMatch } },
                body: patch,
              } as never),
            ),
          )) as SupportMacro;
        } else {
          const body = macroCreate(form);
          saved = (await createKey.run(body, (header) =>
            call(api.POST('/admin/v1/support/macros', { params: { header }, body } as never)),
          )) as SupportMacro;
        }
      }, t('admin.macros.save'));
      if (saved) {
        toast.show({
          tone: 'success',
          message: t(macro ? 'admin.macros.saved' : 'admin.macros.created'),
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
              api.DELETE('/admin/v1/support/macros/{id}', {
                params: { path: { id: macro.id }, header },
                body,
              } as never),
            ),
          ),
        t('admin.macros.delete'),
      );
      setConfirming(false);
      toast.show({ tone: 'success', message: t('admin.macros.deleted') });
      await onDeleted();
    } catch (error) {
      setConfirming(false);
      fail(error);
    } finally {
      setBusy(undefined);
    }
  };

  const askDelete = () => {
    if (form.reason.trim().length < 5) {
      setShown(['reason']);
      return;
    }
    setConfirming(true);
  };

  return (
    <section
      aria-labelledby="macro-editor"
      className="rounded-md border border-border p-4"
      data-testid="macros.editor"
    >
      <h2 id="macro-editor" className="mb-3 text-heading-sm font-bold">
        {macro ? t('admin.macros.edit_title', { name: macro.name }) : t('admin.macros.new_title')}
      </h2>
      {stale ? (
        <div className="mb-3" data-testid="macros.stale">
          <Notice live tone="warning" title={t('admin.macros.stale')}>
            <Button variant="secondary" size="compact" onClick={() => void onReload()}>
              {t('admin.macros.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        <Field label={t('admin.macros.name')} required error={errorOf('name')}>
          {(control) => (
            <TextInput
              {...control}
              value={form.name}
              maxLength={80}
              onChange={(event) => {
                set({ name: event.target.value });
                setDuplicate(false);
              }}
              data-testid="macros.name"
            />
          )}
        </Field>
        <Field
          label={t('admin.macros.topic')}
          requirement={t('admin.common.optional')}
          hint={t('admin.macros.topic_hint')}
          error={errorOf('topic')}
        >
          {(control) => (
            <TextInput
              {...control}
              value={form.topic}
              maxLength={60}
              onChange={(event) => set({ topic: event.target.value })}
              data-testid="macros.topic"
            />
          )}
        </Field>
        <label className="inline-flex items-center gap-1 text-body-sm">
          <Checkbox
            checked={form.active}
            onChange={(event) => set({ active: event.target.checked })}
            data-testid="macros.active"
          />
          {t('admin.macros.active_label')}
        </label>
        <p className="text-caption text-fg-2">
          {t('admin.macros.placeholder_hint', { placeholder: '{nickname}' })}
        </p>
        {MACRO_LOCALES.map((locale) => (
          <Field
            key={locale}
            label={t(LOCALE_LABEL[locale])}
            {...(locale === 'en'
              ? { required: true }
              : { requirement: t('admin.common.optional') })}
            error={
              refused.includes(locale)
                ? t('admin.macros.error_placeholder', { placeholder: '{nickname}' })
                : locale === 'en'
                  ? errorOf('en')
                  : undefined
            }
            counter={{ value: form.text[locale], max: 4000 }}
          >
            {(control) => (
              <TextArea
                {...control}
                value={form.text[locale]}
                maxLength={4000}
                rows={4}
                onChange={(event) => setText(locale, event.target.value)}
                data-testid={`macros.text_${locale}`}
              />
            )}
          </Field>
        ))}
        <Field
          label={t('admin.macros.reason')}
          required
          hint={t('admin.macros.reason_hint')}
          error={errorOf('reason')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.reason}
              maxLength={2000}
              rows={2}
              onChange={(event) => set({ reason: event.target.value })}
              data-testid="macros.reason"
            />
          )}
        </Field>
        {unchanged ? (
          <p className="text-body-sm text-fg-2" data-testid="macros.unchanged">
            {t('admin.macros.unchanged')}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy !== undefined || unchanged}
            loading={busy === 'save'}
            onClick={() => void save()}
            data-testid="macros.save"
          >
            {t(macro ? 'admin.macros.save' : 'admin.macros.create')}
          </Button>
          <Button variant="secondary" disabled={busy !== undefined} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          {macro ? (
            <Button
              variant="destructive-outline"
              disabled={busy !== undefined}
              onClick={askDelete}
              data-testid="macros.delete"
            >
              {t('admin.macros.delete')}
            </Button>
          ) : null}
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(next) => {
          if (!next && busy === undefined) setConfirming(false);
        }}
        title={t('admin.macros.delete')}
        description={macro ? t('admin.macros.delete_body', { name: macro.name }) : ''}
        destructive
        labels={{ confirm: t('admin.macros.delete'), cancel: t('admin.common.cancel') }}
        busy={busy === 'delete'}
        onConfirm={() => void remove()}
      />
    </section>
  );
}
