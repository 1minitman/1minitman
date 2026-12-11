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
} from '@1minitman/ui-web';
import { useState } from 'react';
import { ErrorSummary, ReasonField } from '../access/rbac-ui';
import {
  ANSWER_AS,
  ANSWER_LABEL,
  EFFECT_ROLES,
  KIND_ITEM,
  KIND_WHERE,
  ROLE_LABEL,
  VIBE_CATEGORIES,
  categoryText,
  createBody,
  defaultLabelKey,
  emptyForm,
  englishLabel,
  formErrors,
  formFromRow,
  nextSort,
  patchBody,
  playsText,
  rowKey,
  rowLabelKey,
  type AnyRow,
  type CatalogueForm,
  type CatalogueKind,
  type FormField,
  type OptionSet,
  type VibeCategory,
} from '../lib/catalogues';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import {
  useCatalogueChange,
  useCatalogueCreate,
  useLabelTable,
  type RowRead,
} from './catalogue-queries';

// Board A24e (MOD-02-ADM-03a): one row's form, to add (create mode, GAP-MOD02-100) or change it.
// Each kind shows its own fields; vibes, industries and options use the existing controls until
// their boards are drawn (GAP-MOD02-101). Every write carries a reason; a change sends the
// `ETag` it read, and a row changed meanwhile is refused (412) with "Load the latest"
// (GAP-MOD02-111).

const FIELD_ID: Record<FormField, string> = {
  key: 'catalogue-key',
  labelKey: 'catalogue-label-key',
  aliases: 'catalogue-aliases',
  popularity: 'catalogue-popularity',
  animationRef: 'catalogue-animation',
  setKey: 'catalogue-set',
  reason: 'catalogue-reason',
  form: 'catalogue-form',
};

const isSlugKind = (kind: CatalogueKind) => kind === 'vibes' || kind === 'industries';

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
  const [form, setForm] = useState<CatalogueForm>(() => ({
    ...(read ? formFromRow(read.item) : emptyForm(kind)),
    reason,
  }));
  const [labelTouched, setLabelTouched] = useState(false);
  const [tried, setTried] = useState(false);
  const [stale, setStale] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const errors = formErrors(kind, form, mode);
  const errorOf = (field: FormField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const set = (change: Partial<CatalogueForm>) => setForm((current) => ({ ...current, ...change }));
  /** While the label key is untouched it follows the key, as the seeded rows name theirs. */
  const follow = (change: Partial<CatalogueForm>) =>
    setForm((current) => {
      const next = { ...current, ...change };
      return labelTouched
        ? next
        : { ...next, labelKey: defaultLabelKey(kind, next.key, next.setKey) };
    });
  const item = t(KIND_ITEM[kind]);
  const nameOf = (labelKey: string, fallback: string) =>
    englishLabel(labelKey, english) ?? fallback;
  const pending = create.isPending || change.isPending;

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
    toast.show({ tone: 'error', message: problemMessage(problem) });
  };

  const submit = () => {
    setTried(true);
    setRefusal(undefined);
    if (errors.length > 0) return;
    const name = nameOf(form.labelKey, form.key);
    if (!read) {
      const sorts = rows.flatMap((row) =>
        row.kind === 'prompts' || (row.kind === 'options' && row.row.set_key === form.setKey)
          ? [row.row.sort]
          : [],
      );
      create.mutate(
        { kind, body: createBody(kind, form, nextSort(sorts)) },
        {
          onSuccess: () => {
            toast.show({
              tone: 'success',
              message: t('admin.catalogues.created', { label: name }),
            });
            onDone();
          },
          onError: refused,
        },
      );
      return;
    }
    const body = patchBody(read.item, form);
    if (!body) {
      setRefusal(t('admin.catalogues.unchanged'));
      return;
    }
    change.mutate(
      { kind, id: idOf(read.item), etag: read.etag, body },
      {
        onSuccess: () => {
          toast.show({ tone: 'success', message: t('admin.catalogues.saved', { label: name }) });
          onDone();
        },
        onError: refused,
      },
    );
  };

  const summary = tried
    ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
    : [];
  const setName = (key: string) => {
    const found = sets.find((one) => one.key === key);
    return found ? nameOf(found.label_key, found.key) : key;
  };

  return (
    <div className="flex max-w-3xl flex-col gap-6" data-testid="catalogues.editor">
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
      <ErrorSummary errors={summary} />

      {read ? (
        <div className="flex flex-col gap-1">
          <span className="font-semibold">
            {t(isSlugKind(kind) ? 'admin.catalogues.field_slug' : 'admin.catalogues.field_key')}
          </span>
          <span className="font-mono break-all" data-testid="catalogues.key">
            {rowKey(read.item)}
          </span>
          <span className="text-body-sm text-fg-2">{t('admin.catalogues.key_hint')}</span>
        </div>
      ) : (
        <Field
          id={FIELD_ID.key}
          label={t(isSlugKind(kind) ? 'admin.catalogues.field_slug' : 'admin.catalogues.field_key')}
          requirement={t('admin.common.required')}
          required
          hint={t(
            isSlugKind(kind)
              ? 'admin.catalogues.slug_create_hint'
              : 'admin.catalogues.key_create_hint',
          )}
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

      <KindFields kind={kind} form={form} set={set} errorOf={errorOf} />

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
        <Button onClick={submit} disabled={pending} data-testid="catalogues.save">
          {t(read ? 'admin.catalogues.save' : 'admin.catalogues.create', { item })}
        </Button>
      </span>
    </div>
  );
}

const idOf = (item: AnyRow) => (item.kind === 'effects' ? item.row.key : String(item.row.id));

/** The fields only one kind has. */
function KindFields({
  kind,
  form,
  set,
  errorOf,
}: {
  kind: CatalogueKind;
  form: CatalogueForm;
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
          <Field
            id={FIELD_ID.popularity}
            label={t('admin.catalogues.field_popularity')}
            hint={t('admin.catalogues.popularity_hint')}
            error={errorOf('popularity')}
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
  }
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
            cell: (row) =>
              LOCALE_NAME[row.locale] ? t(LOCALE_NAME[row.locale] as MessageKey) : row.locale,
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
