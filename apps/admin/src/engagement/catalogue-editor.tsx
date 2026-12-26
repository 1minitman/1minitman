import {
  Button,
  DataTable,
  Field,
  Notice,
  SegmentedControl,
  Select,
  TextInput,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { ErrorSummary, ReasonField, SentNotices, useSent } from '../access/rbac-ui';
import {
  ANSWER_AS,
  ANSWER_LABEL,
  HANDLING_PERMISSION,
  EFFECT_ROLES,
  KIND_ITEM,
  KIND_WHERE,
  ROLE_LABEL,
  VIBE_CATEGORIES,
  categoryText,
  changePlan,
  changesHandling,
  createBody,
  defaultLabelKey,
  emptyForm,
  englishLabel,
  formErrors,
  formFromRow,
  nextSort,
  playsText,
  responseText,
  rowId,
  rowKey,
  rowLabelKey,
  type AnyRow,
  type CatalogueForm,
  type CatalogueKind,
  type FormField,
  type OptionSet,
  type VibeCategory,
} from '../lib/catalogues';
import type { SentRequest } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import { isLocale } from '../lib/translation-editor';
import { dataTableLabels } from '../lib/labels';
import { anyFieldError, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import { FlagPendingNotices } from '../platform/flag-ui';
import { usePendingRequests } from '../platform/network-queries';
import {
  REPORT_REASON_TARGET,
  useCatalogueChange,
  useCatalogueCreate,
  useLabelTable,
  type RowRead,
} from './catalogue-queries';

// Board A24e (MOD-02-ADM-03a): one row's form, to add (create mode, GAP-MOD02-100) or change it.
// Each kind shows its own fields; vibes, industries and options use the existing controls until
// their boards are drawn (GAP-MOD02-101). Every write carries a reason; a change sends the
// `ETag` it read, and a row changed meanwhile is refused (412) with "Load the latest"
// (GAP-MOD02-111). A report reason's handling, and a new reason, go to a second admin (202) under
// `abuse_rules.manage` (GAP-MOD02-117 to -119); a language's name and app-language switch are
// read-only here (GAP-MOD02-122, -123).

const FIELD_ID: Record<FormField, string> = {
  key: 'catalogue-key',
  labelKey: 'catalogue-label-key',
  aliases: 'catalogue-aliases',
  popularity: 'catalogue-popularity',
  animationRef: 'catalogue-animation',
  setKey: 'catalogue-set',
  nativeName: 'catalogue-native',
  severity: 'catalogue-severity',
  hours: 'catalogue-hours',
  reason: 'catalogue-reason',
  form: 'catalogue-form',
};

const isSlugKind = (kind: CatalogueKind) => kind === 'vibes' || kind === 'industries';

// P-1021 (X8): the API's body fields, by the form field each is typed in.
const API_PATHS: Readonly<Record<string, FormField>> = {
  key: 'key',
  slug: 'key',
  code: 'key',
  label_key: 'labelKey',
  text_key: 'labelKey',
  name_key: 'labelKey',
  aliases: 'aliases',
  popularity: 'popularity',
  animation_ref: 'animationRef',
  set_key: 'setKey',
  native_name: 'nativeName',
  severity: 'severity',
  sla_minutes: 'hours',
  reason: 'reason',
};

const FIELD_LABEL = (kind: CatalogueKind, field: FormField): MessageKey => {
  switch (field) {
    case 'key':
      return KEY_LABEL(kind);
    case 'labelKey':
      return 'admin.catalogues.field_label_key';
    case 'aliases':
      return 'admin.catalogues.field_aliases';
    case 'popularity':
      return 'admin.catalogues.field_popularity';
    case 'animationRef':
      return 'admin.catalogues.field_animation';
    case 'setKey':
      return 'admin.catalogues.field_set';
    case 'nativeName':
      return 'admin.catalogues.field_native';
    case 'severity':
      return 'admin.catalogues.field_severity';
    case 'hours':
      return 'admin.catalogues.field_hours';
    default:
      return 'admin.sessions.reason';
  }
};

const KEY_LABEL = (kind: CatalogueKind): MessageKey =>
  kind === 'languages'
    ? 'admin.catalogues.field_code'
    : isSlugKind(kind)
      ? 'admin.catalogues.field_slug'
      : 'admin.catalogues.field_key';

const KEY_HINT = (kind: CatalogueKind): MessageKey =>
  kind === 'languages'
    ? 'admin.catalogues.code_create_hint'
    : isSlugKind(kind)
      ? 'admin.catalogues.slug_create_hint'
      : 'admin.catalogues.key_create_hint';

export interface EditorProps {
  kind: CatalogueKind;
  /** The row and its `ETag` when changing; absent when adding. */
  read?: RowRead;
  /** Every row of the kind, for the next sort of a new row (GAP-MOD02-102). */
  rows: readonly AnyRow[];
  sets: readonly OptionSet[];
  english: ReadonlyMap<string, string> | undefined;
  onDone: () => void;
  onReload: () => void;
  /** The reason typed before a fresh read, kept across "Load the latest" (GAP-MOD02-111). */
  reason?: string;
  onReason?: (reason: string) => void;
}

export function CatalogueEditor({
  kind,
  read,
  rows,
  sets,
  english,
  onDone,
  onReload,
  reason = '',
  onReason,
}: EditorProps) {
  const mode = read ? 'edit' : 'create';
  const create = useCatalogueCreate();
  const change = useCatalogueChange();
  const toast = useToast();
  const { holds } = useHolds();
  const { names } = useAdminNames();
  const { sent, add } = useSent();
  const mayHandle = holds(HANDLING_PERMISSION);
  const isReason = kind === 'report-reasons';
  const waiting = usePendingRequests(REPORT_REASON_TARGET, isReason);
  const [original] = useState(() => (read ? formFromRow(read.item) : undefined));
  const [form, setForm] = useState<CatalogueForm>(() => ({
    ...(read ? formFromRow(read.item) : emptyForm(kind)),
    reason,
  }));
  const [labelTouched, setLabelTouched] = useState(false);
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const [stale, setStale] = useState(false);
  const appLocale = read?.item.kind === 'languages' && read.item.row.is_app_locale;
  const [refusal, setRefusal] = useState<string>();
  // P-1021 (X8): the fields the API refused (422 `validation`), under each field until it changes.
  const [server, setServer] = useState<Partial<Record<FormField, string>>>({});
  const errors = formErrors(kind, form, mode, original);
  const errorOf = (field: FormField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : server[field];
  };
  const set = (change: Partial<CatalogueForm>) => {
    setServer({});
    setForm((current) => ({ ...current, ...change }));
  };
  /** While the label key is untouched it follows the key, as the seeded rows name theirs. */
  const follow = (change: Partial<CatalogueForm>) => {
    setServer({});
    setForm((current) => {
      const next = { ...current, ...change };
      return labelTouched
        ? next
        : { ...next, labelKey: defaultLabelKey(kind, next.key, next.setKey) };
    });
  };
  const item = t(KIND_ITEM[kind]);
  const nameOf = (labelKey: string, fallback: string) =>
    englishLabel(labelKey, english) ?? fallback;
  // After a request is sent, the form waits for the second admin (A24e "Already sent").
  const pending = create.isPending || change.isPending || sent.length > 0;
  const approval = isReason && (!read || changesHandling(read.item, form));

  /** A 202 stays on the page with the sent notice; a save goes back to the list. */
  const answered = (request: SentRequest | null, message: string) => {
    if (request) {
      add([request]);
      set({ reason: '' });
      onReason?.('');
      return;
    }
    toast.show({ tone: 'success', message });
    onDone();
  };

  const refused = (failure: unknown) => {
    const problem = problemOf(failure);
    if (problem.reason === 'precondition_failed') {
      setStale(true);
      return;
    }
    if (problem.reason === 'duplicate') {
      setRefusal(t('admin.catalogues.duplicate'));
      return;
    }
    // P-1021 (X8): a refused field is said under the field, and the form keeps what was typed.
    const fields = fieldErrorsOf(problem, API_PATHS, (field) => t(FIELD_LABEL(kind, field)));
    if (anyFieldError(fields)) {
      setServer(fields);
      focusInvalid();
      return;
    }
    toast.show({ tone: 'error', message: problemMessage(problem) });
  };

  const submit = () => {
    setTried(true);
    setRefusal(undefined);
    setServer({});
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    const name = nameOf(form.labelKey, kind === 'languages' ? form.nativeName : form.key);
    if (!read) {
      const sorts = rows.flatMap((row) =>
        row.kind === 'prompts' ||
        row.kind === 'report-reasons' ||
        (row.kind === 'options' && row.row.set_key === form.setKey)
          ? [row.row.sort]
          : [],
      );
      create.mutate(
        { kind, body: createBody(kind, form, nextSort(sorts)) },
        {
          onSuccess: (request) => answered(request, t('admin.catalogues.created', { label: name })),
          onError: refused,
        },
      );
      return;
    }
    const plan = changePlan(read.item, form);
    if (!plan) {
      setRefusal(t('admin.catalogues.unchanged'));
      return;
    }
    if ('mixed' in plan) {
      setRefusal(t('admin.catalogues.mixed'));
      return;
    }
    change.mutate(
      { kind, id: rowId(read.item), etag: read.etag, body: plan.body },
      {
        onSuccess: (request) => answered(request, t('admin.catalogues.saved', { label: name })),
        onError: refused,
      },
    );
  };

  const summary =
    tried && errors.length > 0
      ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
      : (Object.entries(server) as [FormField, string | undefined][]).flatMap(([field, message]) =>
          message ? [{ id: FIELD_ID[field], message }] : [],
        );
  const setName = (key: string) => {
    const found = sets.find((one) => one.key === key);
    return found ? nameOf(found.label_key, found.key) : key;
  };

  return (
    <div
      ref={summaryScope}
      className="flex max-w-3xl flex-col gap-6"
      data-testid="catalogues.editor"
    >
      <SentNotices sent={sent} />
      {appLocale ? (
        // P-1016 (A8): the API refuses every catalogue change to an app language (409, TRX-027):
        // it is a market, changed under Markets. The row is shown, and nothing offers to save it.
        <div data-testid="catalogues.app_locale">
          <Notice
            tone="info"
            title={t('admin.catalogues.app_locale_title')}
            action={
              <Button asChild variant="secondary">
                <Link to="/platform/markets">{t('admin.catalogues.app_locale_markets')}</Link>
              </Button>
            }
          >
            {t('admin.catalogues.app_locale_body')}
          </Notice>
        </div>
      ) : null}
      {read && isReason ? (
        <FlagPendingNotices
          requests={waiting.pendingFor(rowKey(read.item))}
          names={names}
          onlyMine={waiting.onlyMine}
        />
      ) : null}
      {stale ? (
        <div data-testid="catalogues.stale">
          <Notice
            tone="error"
            title={t('admin.catalogues.changed_title')}
            action={
              <Button variant="secondary" onClick={onReload} data-testid="catalogues.reload">
                {t('admin.catalogues.load_latest')}
              </Button>
            }
          >
            {t('admin.catalogues.changed_body')}
          </Notice>
        </div>
      ) : null}
      {refusal ? (
        <div data-testid="catalogues.refused">
          <Notice tone="error" title={refusal} />
        </div>
      ) : null}
      <ErrorSummary errors={summary} focused />

      {read ? (
        <div className="flex flex-col gap-1">
          <span className="font-semibold">{t(KEY_LABEL(kind))}</span>
          <span className="font-mono break-all" data-testid="catalogues.key">
            {rowKey(read.item)}
          </span>
          <span className="text-body-sm text-fg-2">{t('admin.catalogues.key_hint')}</span>
        </div>
      ) : (
        <Field
          id={FIELD_ID.key}
          label={t(KEY_LABEL(kind))}
          requirement={t('admin.common.required')}
          required
          hint={t(KEY_HINT(kind))}
          error={errorOf('key')}
        >
          {(control) => (
            <TextInput
              {...control}
              className="font-mono"
              spellCheck={false}
              value={form.key}
              onChange={(event) => follow({ key: event.target.value })}
              data-testid="catalogues.field-key"
            />
          )}
        </Field>
      )}

      {kind === 'options' ? (
        read ? (
          <div className="flex flex-col gap-1">
            <span className="font-semibold">{t('admin.catalogues.field_set')}</span>
            <span>{setName(form.setKey)}</span>
          </div>
        ) : (
          <Field
            id={FIELD_ID.setKey}
            label={t('admin.catalogues.field_set')}
            requirement={t('admin.common.required')}
            required
            error={errorOf('setKey')}
          >
            {(control) => (
              <Select
                {...control}
                value={form.setKey}
                onChange={(event) => follow({ setKey: event.target.value })}
                data-testid="catalogues.field-set"
              >
                <option value="">{t('admin.catalogues.set_choose')}</option>
                {sets.map((one) => (
                  <option key={one.key} value={one.key}>
                    {setName(one.key)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )
      ) : null}

      {read && kind === 'languages' ? (
        <div className="flex flex-col gap-1">
          <span className="font-semibold">{t('admin.catalogues.field_label_key')}</span>
          <span className="font-mono break-all">{form.labelKey}</span>
          <span className="text-body-sm text-fg-2">{t('admin.catalogues.label_key_hint')}</span>
        </div>
      ) : (
        <Field
          id={FIELD_ID.labelKey}
          label={t('admin.catalogues.field_label_key')}
          requirement={t('admin.common.required')}
          required
          hint={t('admin.catalogues.label_key_hint')}
          error={errorOf('labelKey')}
        >
          {(control) => (
            <TextInput
              {...control}
              className="font-mono"
              spellCheck={false}
              value={form.labelKey}
              onChange={(event) => {
                setLabelTouched(true);
                set({ labelKey: event.target.value });
              }}
              data-testid="catalogues.field-label-key"
            />
          )}
        </Field>
      )}

      <KindFields
        kind={kind}
        mode={mode}
        form={form}
        original={original}
        appLanguage={read?.item.kind === 'languages' && read.item.row.is_app_locale}
        mayHandle={mayHandle}
        set={set}
        errorOf={errorOf}
      />

      {read ? (
        <div className="flex flex-col gap-1">
          <SegmentedControl
            label={t('admin.catalogues.field_status')}
            options={[
              { value: 'on', label: t('admin.catalogues.status_on') },
              { value: 'off', label: t('admin.catalogues.status_off') },
            ]}
            value={form.isActive ? 'on' : 'off'}
            onChange={(value) => set({ isActive: value === 'on' })}
            data-testid="catalogues.field-status"
          />
          <span className="text-body-sm text-fg-2">{t('admin.catalogues.status_hint')}</span>
        </div>
      ) : null}

      {read ? <LabelTable labelKey={rowLabelKey(read.item)} /> : null}

      <section className="flex flex-col gap-1" data-testid="catalogues.where">
        <h2 className="font-bold">{t('admin.catalogues.where_title')}</h2>
        <p className="text-fg-2">
          {t(KIND_WHERE[kind], { set: form.setKey ? setName(form.setKey) : '' })}
        </p>
      </section>

      <ReasonField
        id={FIELD_ID.reason}
        value={form.reason}
        onChange={(typed) => {
          set({ reason: typed });
          onReason?.(typed);
        }}
        error={errorOf('reason')}
      />
      <span className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={onDone} data-testid="catalogues.cancel">
          {t('admin.common.cancel')}
        </Button>
        {appLocale ? null : (
          <Button onClick={submit} disabled={pending} data-testid="catalogues.save">
            {approval
              ? t('admin.catalogues.send_for_approval')
              : t(read ? 'admin.catalogues.save' : 'admin.catalogues.create', { item })}
          </Button>
        )}
      </span>
      {sent.length > 0 ? <p className="text-fg-2">{t('admin.catalogues.sent_waiting')}</p> : null}
    </div>
  );
}

/** The fields only one kind has. */
function KindFields({
  kind,
  mode,
  form,
  original,
  appLanguage,
  mayHandle,
  set,
  errorOf,
}: {
  kind: CatalogueKind;
  mode: 'create' | 'edit';
  form: CatalogueForm;
  appLanguage: boolean;
  original: CatalogueForm | undefined;
  mayHandle: boolean;
  set: (change: Partial<CatalogueForm>) => void;
  errorOf: (field: FormField) => string | undefined;
}) {
  switch (kind) {
    case 'prompts':
      // "Voice answers are up to 20 seconds" has no source key and is left out (GAP-MOD02-103).
      return (
        <SegmentedControl
          label={t('admin.catalogues.field_answer')}
          options={ANSWER_AS.map((value) => ({ value, label: t(ANSWER_LABEL[value]) }))}
          value={form.answer}
          onChange={(answer) => set({ answer })}
          data-testid="catalogues.field-answer"
        />
      );
    case 'effects':
      return (
        <>
          <RoleChips value={form.role} onChange={(role) => set({ role })} />
          <Field
            id={FIELD_ID.animationRef}
            label={t('admin.catalogues.field_animation')}
            requirement={t('admin.common.required')}
            required
            error={errorOf('animationRef')}
          >
            {(control) => (
              <TextInput
                {...control}
                className="font-mono"
                spellCheck={false}
                value={form.animationRef}
                onChange={(event) => set({ animationRef: event.target.value })}
                data-testid="catalogues.field-animation"
              />
            )}
          </Field>
          <div className="flex flex-col gap-1">
            <span className="font-semibold">{t('admin.catalogues.field_plays')}</span>
            <span>{playsText(true)}</span>
          </div>
        </>
      );
    case 'vibes':
      return (
        <>
          <Field id="catalogue-category" label={t('admin.catalogues.field_category')}>
            {(control) => (
              <Select
                {...control}
                value={form.category}
                onChange={(event) => set({ category: event.target.value as VibeCategory })}
                data-testid="catalogues.field-category"
              >
                {VIBE_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {categoryText(category)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Aliases form={form} set={set} error={errorOf('aliases')} />
          <Popularity form={form} set={set} error={errorOf('popularity')} />
        </>
      );
    case 'industries':
      return <Aliases form={form} set={set} error={errorOf('aliases')} />;
    case 'options':
      return (
        <label className="flex min-h-6 items-center gap-2 font-semibold">
          <input
            type="checkbox"
            className="size-5 cursor-pointer accent-fg"
            checked={form.preferNot}
            onChange={(event) => set({ preferNot: event.target.checked })}
            data-testid="catalogues.field-prefer-not"
          />
          {t('admin.catalogues.field_prefer_not')}
        </label>
      );
    case 'languages':
      return (
        <LanguageFields
          mode={mode}
          form={form}
          appLanguage={appLanguage}
          set={set}
          errorOf={errorOf}
        />
      );
    case 'report-reasons':
      return (
        <HandlingFields
          form={form}
          original={original}
          mayHandle={mayHandle}
          set={set}
          errorOf={errorOf}
        />
      );
  }
}

/**
 * A language's fields (GAP-MOD02-122): its native name is set when it is added and read-only
 * after; aliases and popularity change; "App language" is read-only (GAP-MOD02-123).
 */
function LanguageFields({
  mode,
  form,
  appLanguage,
  set,
  errorOf,
}: {
  mode: 'create' | 'edit';
  form: CatalogueForm;
  appLanguage: boolean;
  set: (change: Partial<CatalogueForm>) => void;
  errorOf: (field: FormField) => string | undefined;
}) {
  return (
    <>
      {mode === 'create' ? (
        <Field
          id={FIELD_ID.nativeName}
          label={t('admin.catalogues.field_native')}
          requirement={t('admin.common.required')}
          required
          hint={t('admin.catalogues.native_hint')}
          error={errorOf('nativeName')}
        >
          {(control) => (
            <TextInput
              {...control}
              value={form.nativeName}
              onChange={(event) => set({ nativeName: event.target.value })}
              data-testid="catalogues.field-native"
            />
          )}
        </Field>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <span className="font-semibold">{t('admin.catalogues.field_native')}</span>
            <span data-testid="catalogues.native">{form.nativeName}</span>
          </div>
          <div className="flex flex-col gap-1" data-testid="catalogues.app-language">
            <span className="font-semibold">{t('admin.catalogues.field_app_language')}</span>
            <span>{t(appLanguage ? 'admin.catalogues.yes' : 'admin.catalogues.no')}</span>
          </div>
        </>
      )}
      <Aliases form={form} set={set} error={errorOf('aliases')} />
      <Popularity form={form} set={set} error={errorOf('popularity')} />
    </>
  );
}

/**
 * A report reason's handling (A24e; GAP-MOD02-115 to -118): severity, the response time in whole
 * hours and whether a human looks within the hour. Read-only without `abuse_rules.manage`.
 */
function HandlingFields({
  form,
  original,
  mayHandle,
  set,
  errorOf,
}: {
  form: CatalogueForm;
  original: CatalogueForm | undefined;
  mayHandle: boolean;
  set: (change: Partial<CatalogueForm>) => void;
  errorOf: (field: FormField) => string | undefined;
}) {
  if (!mayHandle) {
    const minutes = Number(form.hours) * 60;
    return (
      <div className="flex flex-col gap-2" data-testid="catalogues.handling">
        <span>
          {t('admin.catalogues.field_severity')}: {form.severity}
        </span>
        <span>
          {t('admin.catalogues.field_hours')}: {responseText(minutes)}
        </span>
        <span>
          {t('admin.catalogues.field_human')}:{' '}
          {t(form.human ? 'admin.catalogues.yes' : 'admin.catalogues.no')}
        </span>
        <span className="text-body-sm text-fg-2">
          {t('admin.catalogues.handling_no_permission')}
        </span>
      </div>
    );
  }
  // "Was 24 h." once the hours differ from the row (A24e).
  const was =
    original && form.hours !== original.hours
      ? t('admin.catalogues.was', { value: responseText(Number(original.hours) * 60) })
      : undefined;
  return (
    <div className="flex flex-col gap-4" data-testid="catalogues.handling">
      <Field
        id={FIELD_ID.severity}
        label={t('admin.catalogues.field_severity')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('severity')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={form.severity}
            onChange={(event) => set({ severity: event.target.value })}
            data-testid="catalogues.field-severity"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.hours}
        label={t('admin.catalogues.field_hours')}
        requirement={t('admin.common.required')}
        required
        hint={was}
        error={errorOf('hours')}
      >
        {(control) => (
          <TextInput
            {...control}
            inputMode="numeric"
            value={form.hours}
            onChange={(event) => set({ hours: event.target.value })}
            data-testid="catalogues.field-hours"
          />
        )}
      </Field>
      <label className="flex min-h-6 items-center gap-2 font-semibold">
        <input
          type="checkbox"
          className="size-5 cursor-pointer accent-fg"
          checked={form.human}
          onChange={(event) => set({ human: event.target.checked })}
          data-testid="catalogues.field-human"
        />
        {t('admin.catalogues.field_human')}
      </label>
      <span className="text-body-sm text-fg-2">{t('admin.catalogues.handling_note')}</span>
    </div>
  );
}

function Popularity({
  form,
  set,
  error,
}: {
  form: CatalogueForm;
  set: (change: Partial<CatalogueForm>) => void;
  error: string | undefined;
}) {
  return (
    <Field
      id={FIELD_ID.popularity}
      label={t('admin.catalogues.field_popularity')}
      hint={t('admin.catalogues.popularity_hint')}
      error={error}
    >
      {(control) => (
        <TextInput
          {...control}
          inputMode="numeric"
          value={form.popularity}
          onChange={(event) => set({ popularity: event.target.value })}
          data-testid="catalogues.field-popularity"
        />
      )}
    </Field>
  );
}

function Aliases({
  form,
  set,
  error,
}: {
  form: CatalogueForm;
  set: (change: Partial<CatalogueForm>) => void;
  error: string | undefined;
}) {
  return (
    <Field
      id={FIELD_ID.aliases}
      label={t('admin.catalogues.field_aliases')}
      hint={t('admin.catalogues.aliases_hint')}
      error={error}
    >
      {(control) => (
        <TextInput
          {...control}
          value={form.aliases}
          onChange={(event) => set({ aliases: event.target.value })}
          data-testid="catalogues.field-aliases"
        />
      )}
    </Field>
  );
}

/**
 * "Who can use it": Premium and up is `CLASSIC`, Gold only is `SUPER` (ADR-0040 §4, STD-04;
 * GAP-MOD02-104). The two Free choices are shown, and can't be picked, as on A24e (rule 18).
 */
function RoleChips({
  value,
  onChange,
}: {
  value: (typeof EFFECT_ROLES)[number];
  onChange: (role: (typeof EFFECT_ROLES)[number]) => void;
}) {
  const free: MessageKey[] = ['admin.catalogues.role_free', 'admin.catalogues.role_free_badge'];
  return (
    <fieldset className="flex flex-col gap-2" data-testid="catalogues.field-who">
      <legend className="font-semibold">{t('admin.catalogues.field_who')}</legend>
      <span className="flex flex-wrap gap-4">
        {free.map((label) => (
          <label key={label} className="flex min-h-6 items-center gap-2 text-fg-2">
            <input type="radio" name="catalogue-who" disabled className="size-5" />
            {t(label)}
          </label>
        ))}
        {EFFECT_ROLES.map((role) => (
          <label key={role} className="flex min-h-6 items-center gap-2">
            <input
              type="radio"
              name="catalogue-who"
              className="size-5 cursor-pointer accent-fg"
              checked={value === role}
              onChange={() => onChange(role)}
            />
            {t(ROLE_LABEL[role])}
          </label>
        ))}
      </span>
      <span className="text-body-sm text-fg-2">{t('admin.catalogues.who_hint')}</span>
    </fieldset>
  );
}

interface LabelRow {
  locale: string;
  value: string;
  status: string;
}

const LOCALE_NAME: Record<string, MessageKey> = {
  en: 'admin.catalogues.locale_en',
  pcm: 'admin.catalogues.locale_pcm',
  fr: 'admin.catalogues.locale_fr',
};

/** A24e "Label": the key in each language with its review state, read-only (GAP-MOD02-99). */
function LabelTable({ labelKey }: { labelKey: string }) {
  const { allowed, query } = useLabelTable(labelKey);
  const body = !allowed ? (
    <p className="text-fg-2">{t('admin.catalogues.labels_no_access')}</p>
  ) : query.isError ? (
    <p className="text-fg-2">{t('admin.catalogues.labels_failed')}</p>
  ) : query.isPending ? null : query.data.length === 0 ? (
    <p className="text-fg-2">{t('admin.catalogues.labels_none')}</p>
  ) : (
    <DataTable
      caption={t('admin.catalogues.labels_caption', { key: labelKey })}
      columns={
        [
          {
            id: 'locale',
            header: t('admin.catalogues.labels_language'),
            priority: true,
            // Each language opens the text on its translation page (A25e, GAP-MOD02-131).
            cell: (row) => (
              <Link
                to="/comms/translations/$key"
                params={{ key: labelKey }}
                search={isLocale(row.locale) ? { locale: row.locale } : {}}
                className="underline"
              >
                {LOCALE_NAME[row.locale] ? t(LOCALE_NAME[row.locale] as MessageKey) : row.locale}
              </Link>
            ),
          },
          {
            id: 'value',
            header: t('admin.catalogues.labels_text'),
            priority: true,
            cell: (row) => row.value,
          },
          {
            id: 'status',
            header: t('admin.catalogues.labels_status'),
            cell: (row) => t(`admin.catalogues.label_status_${row.status}` as MessageKey),
          },
        ] satisfies DataTableColumn<LabelRow>[]
      }
      rows={query.data}
      getRowId={(row) => row.locale}
      getRowLabel={(row) => row.locale}
      labels={dataTableLabels<LabelRow>(query.data.length)}
    />
  );
  return (
    <section className="flex flex-col gap-2" data-testid="catalogues.labels">
      <h2 className="font-bold">{t('admin.catalogues.labels_title')}</h2>
      {body}
    </section>
  );
}
