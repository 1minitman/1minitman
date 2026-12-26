import {
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Field,
  Notice,
  StatusBadge,
  TextArea,
  TextInput,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  categoryCreate,
  categoryErrors,
  categoryEtag,
  categoryForm,
  categoryPatch,
  emptyCategoryForm,
  type CategoryField,
  type CategoryForm,
  type HelpCategory,
} from '../lib/help';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { dataTableLabels } from '../lib/labels';
import { anyFieldError, call, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import { PageHeader } from '../shell/page-header';
import { helpCategoriesQuery } from '../support/help-queries';
import { supportCrumbs } from '../support/support-ui';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/help/categories` (MOD-14-ADM, P-0743; MOD-14-API-04): every help
// category, active or not, in `sort` order, and an editor beside the list (`?edit=new`,
// `?edit=<id>`): key, title key (an i18n key), icon, deep link, sort and active, each write with a
// reason. A change sends only what changed with `If-Match` = the row's `etag`. Needs help.manage.

interface CategorySearch {
  edit?: string;
}

export const Route = createFileRoute('/support/help/categories')({
  validateSearch: (raw: Record<string, unknown>): CategorySearch =>
    (typeof raw.edit === 'string' && /^(new|\d{1,5})$/.test(raw.edit)) ||
    (typeof raw.edit === 'number' && Number.isInteger(raw.edit))
      ? { edit: String(raw.edit) }
      : {},
  component: HelpCategories,
});

const helpCrumbs = (label: string) =>
  supportCrumbs({ label: t('admin.help.title'), to: '/support/help' }, { label });

function HelpCategories() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const query = useQuery(helpCategoriesQuery);
  const rows = query.data?.items ?? [];
  const open = search.edit;
  const editing = open && open !== 'new' ? rows.find((row) => String(row.id) === open) : undefined;
  const edit = (id: string | undefined) =>
    void navigate({ search: id === undefined ? {} : { edit: id }, replace: true });

  const columns: DataTableColumn<HelpCategory>[] = [
    {
      id: 'key',
      header: t('admin.help.category_key'),
      priority: true,
      cell: (category) => (
        <span>
          <span className="font-mono font-bold" data-testid="help.category_row">
            {category.key}
          </span>
          <span className="block text-caption text-fg-2">{category.title_key}</span>
        </span>
      ),
    },
    { id: 'icon', header: t('admin.help.category_icon'), cell: (category) => category.icon },
    { id: 'sort', header: t('admin.help.category_sort'), cell: (category) => category.sort },
    {
      id: 'state',
      header: t('admin.help.column_status'),
      cell: (category) => (
        <StatusBadge tone={category.is_active ? 'success' : 'neutral'}>
          {t(category.is_active ? 'admin.help.active' : 'admin.help.inactive')}
        </StatusBadge>
      ),
    },
  ];

  const missing = open !== undefined && open !== 'new' && query.isSuccess && !editing;

  return (
    <>
      <PageHeader
        title={t('admin.help.categories')}
        description={t('admin.help.categories_description')}
        crumbs={helpCrumbs(t('admin.help.categories'))}
        actions={
          <Button onClick={() => edit('new')} data-testid="help.new_category">
            {t('admin.help.new_category')}
          </Button>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div>
          {query.isPending ? (
            <Loading />
          ) : query.isError ? (
            <LoadFailed
              title={t('admin.help.categories_failed')}
              error={query.error}
              onRetry={() => void query.refetch()}
            />
          ) : rows.length === 0 ? (
            <EmptyState title={t('admin.help.categories_empty')} />
          ) : (
            <DataTable
              caption={t('admin.help.categories')}
              columns={columns}
              rows={rows}
              getRowId={(category) => String(category.id)}
              getRowLabel={(category) => category.key}
              rowActions={(category) => (
                <Button
                  variant="ghost"
                  size="compact"
                  aria-label={t('admin.help.edit_category_label', { key: category.key })}
                  onClick={() => edit(String(category.id))}
                  data-testid="help.edit_category"
                >
                  {t('admin.help.edit')}
                </Button>
              )}
              labels={dataTableLabels<HelpCategory>(rows.length)}
              data-testid="help.categories_table"
            />
          )}
        </div>
        <div>
          {missing ? (
            <Notice tone="error" title={t('admin.help.category_not_found')} />
          ) : open === 'new' || editing ? (
            <CategoryEditor
              key={editing ? `${editing.id}:${editing.etag}` : 'new'}
              category={editing}
              onSaved={async (saved) => {
                await query.refetch();
                edit(String(saved.id));
              }}
              onClose={() => edit(undefined)}
              onReload={async () => {
                await query.refetch();
              }}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}

const FIELD_ERROR: Record<CategoryField, MessageKey> = {
  key: 'admin.help.error_category_key',
  titleKey: 'admin.help.error_title_key',
  icon: 'admin.help.error_icon',
  deepLink: 'admin.help.error_deep_link',
  sort: 'admin.help.error_sort',
  reason: 'admin.help.error_reason',
};

// P-1021 (X8): the API's body fields, by the form field each is typed in, and each field's name.
const SERVER_FIELDS: Readonly<Record<string, CategoryField>> = {
  key: 'key',
  title_key: 'titleKey',
  icon: 'icon',
  deep_link: 'deepLink',
  sort: 'sort',
  reason: 'reason',
};
const FIELD_LABEL: Record<CategoryField, MessageKey> = {
  key: 'admin.help.category_key',
  titleKey: 'admin.help.category_title_key',
  icon: 'admin.help.category_icon',
  deepLink: 'admin.help.category_deep_link',
  sort: 'admin.help.category_sort',
  reason: 'admin.help.reason',
};

function CategoryEditor({
  category,
  onSaved,
  onClose,
  onReload,
}: {
  category: HelpCategory | undefined;
  onSaved: (saved: HelpCategory) => Promise<void>;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const toast = useToast();
  const stepUp = useStepUp();
  const createKey = useActionKey();
  const editKey = useActionKey();
  const [form, setForm] = useState<CategoryForm>(() =>
    category ? categoryForm(category) : emptyCategoryForm(),
  );
  const [shown, setShown] = useState<CategoryField[]>([]);
  const [duplicate, setDuplicate] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  // P-1021 (X8): the fields the API refused (422 `validation`), under each until the form changes.
  const [server, setServer] = useState<Partial<Record<CategoryField, string>>>({});
  const patch = category ? categoryPatch(category, form) : null;
  const unchanged = category !== undefined && patch === null;
  const set = (next: Partial<CategoryForm>) => {
    setServer({});
    setForm((current) => ({ ...current, ...next }));
  };
  const errorOf = (field: CategoryField) =>
    field === 'key' && duplicate
      ? t('admin.help.error_duplicate_key')
      : shown.includes(field) && categoryErrors(form).includes(field)
        ? t(FIELD_ERROR[field])
        : server[field];

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const save = async () => {
    const errors = categoryErrors(form);
    setShown(errors);
    setDuplicate(false);
    setServer({});
    if (errors.length > 0) focusInvalid();
    if (errors.length > 0 || unchanged) return;
    setBusy(true);
    try {
      let saved: HelpCategory | undefined;
      await stepUp.run(async () => {
        if (category) {
          // The key goes with this edit of this version (P-0994): a retry is answered once.
          const ifMatch = categoryEtag(category);
          saved = (await editKey.run({ ifMatch, patch }, (header) =>
            call(
              api.PATCH('/admin/v1/help/categories/{id}', {
                params: { path: { id: category.id }, header: { ...header, 'if-match': ifMatch } },
                body: patch,
              } as never),
            ),
          )) as HelpCategory;
        } else {
          const body = categoryCreate(form);
          saved = (await createKey.run(body, (header) =>
            call(api.POST('/admin/v1/help/categories', { params: { header }, body } as never)),
          )) as HelpCategory;
        }
      }, t('admin.help.save'));
      if (saved) {
        toast.show({ tone: 'success', message: t('admin.help.category_saved') });
        await onSaved(saved);
      }
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        // P-1021 (X8): a refused field is said under it, and the form keeps what was typed.
        const fields = fieldErrorsOf(problem, SERVER_FIELDS, (field) => t(FIELD_LABEL[field]));
        if (problem.reason === 'precondition_failed') setStale(true);
        else if (problem.reason === 'duplicate') setDuplicate(true);
        else if (anyFieldError(fields)) setServer(fields);
        else toast.show({ tone: 'error', message: problemMessage(problem) });
      }
    } finally {
      setBusy(false);
    }
  };

  const text = (
    field: Exclude<CategoryField, 'reason'>,
    label: MessageKey,
    max: number,
    extra: { hint?: string; optional?: boolean; mono?: boolean } = {},
  ) => (
    <Field
      label={t(label)}
      {...(extra.optional ? { requirement: t('admin.common.optional') } : { required: true })}
      {...(extra.hint ? { hint: extra.hint } : {})}
      error={errorOf(field)}
    >
      {(control) => (
        <TextInput
          {...control}
          value={form[field]}
          maxLength={max}
          className={extra.mono ? 'font-mono' : undefined}
          onChange={(event) => {
            set({ [field]: event.target.value } as Partial<CategoryForm>);
            if (field === 'key') setDuplicate(false);
          }}
          data-testid={`help.category_${field}`}
        />
      )}
    </Field>
  );

  return (
    <section
      aria-labelledby="category-editor"
      className="rounded-md border border-border p-4"
      data-testid="help.category_editor"
    >
      <h2 id="category-editor" className="mb-3 text-heading-sm font-bold">
        {category
          ? t('admin.help.edit_category_title', { key: category.key })
          : t('admin.help.new_category')}
      </h2>
      {stale ? (
        <div className="mb-3" data-testid="help.stale">
          <Notice live tone="warning" title={t('admin.help.stale')}>
            <Button variant="secondary" size="compact" onClick={() => void onReload()}>
              {t('admin.help.load_latest')}
            </Button>
          </Notice>
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        {text('key', 'admin.help.category_key', 40, {
          hint: t('admin.help.category_key_hint'),
          mono: true,
        })}
        {text('titleKey', 'admin.help.category_title_key', 120, {
          hint: t('admin.help.title_key_hint'),
          mono: true,
        })}
        {text('icon', 'admin.help.category_icon', 40)}
        {text('deepLink', 'admin.help.category_deep_link', 120, { optional: true })}
        {text('sort', 'admin.help.category_sort', 6, { hint: t('admin.help.sort_hint') })}
        <label className="inline-flex items-center gap-1 text-body-sm">
          <Checkbox
            checked={form.active}
            onChange={(event) => set({ active: event.target.checked })}
            data-testid="help.category_active"
          />
          {t('admin.help.category_active')}
        </label>
        <Field
          label={t('admin.help.reason')}
          required
          hint={t('admin.help.reason_hint')}
          error={errorOf('reason')}
        >
          {(control) => (
            <TextArea
              {...control}
              value={form.reason}
              maxLength={2000}
              rows={2}
              onChange={(event) => set({ reason: event.target.value })}
              data-testid="help.category_reason"
            />
          )}
        </Field>
        {unchanged ? <p className="text-body-sm text-fg-2">{t('admin.help.unchanged')}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy || unchanged}
            loading={busy}
            onClick={() => void save()}
            data-testid="help.category_save"
          >
            {t(category ? 'admin.help.save' : 'admin.help.create_category')}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
        </div>
      </div>
    </section>
  );
}
