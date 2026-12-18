import type { AdminSavedView } from '@1minitman/contracts';
import { Button, ConfirmDialog, Field, Select, TextInput, useToast } from '@1minitman/ui-web';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import type { MemberSearch } from '../lib/members';
import { call, problemMessage, problemOf } from '../lib/problem';
import {
  DIRECTORY_MODULE,
  VIEW_NAME_MAX,
  isCurrentView,
  searchOfView,
  viewNameError,
  viewQuery,
} from '../lib/saved-views';

// A09's saved views (P-0693, TRX-470): the admin's own views of the directory, then those shared
// with a role they hold (read-only here; sharing waits for GAP-MOD01-71, P-0700). A view saves
// the URL's filters and sort only, never a full email or phone number (lib/saved-views.ts).
// A change or delete sends the view's `version` as `If-Match` (P-0701), so a stale one is 412.

export const savedViewsQuery = queryOptions({
  queryKey: ['saved-views', DIRECTORY_MODULE],
  queryFn: () =>
    call(api.GET('/admin/v1/saved-views', { params: { query: { module: DIRECTORY_MODULE } } })),
  retry: false,
});

type Dialog = { kind: 'save' } | { kind: 'delete'; view: AdminSavedView } | undefined;

export function SavedViews({
  search,
  online,
  onApply,
}: {
  search: MemberSearch;
  online: boolean;
  onApply: (search: MemberSearch) => void;
}) {
  const views = useQuery(savedViewsQuery);
  const queryClient = useQueryClient();
  const toast = useToast();
  const key = useActionKey();
  const [chosen, setChosen] = useState<string>('');
  const [dialog, setDialog] = useState<Dialog>();
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const items = views.data?.items ?? [];
  const own = items.filter((view) => !view.shared);
  const shared = items.filter((view) => view.shared);
  const current = items.find((view) => view.id === chosen);
  const editable = current && !current.shared;
  const changed = current ? !isCurrentView(current.query, search) : false;

  const write = async (run: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await run();
      toast.show({ tone: 'success', message: done });
      setDialog(undefined);
      await queryClient.invalidateQueries({ queryKey: savedViewsQuery.queryKey });
    } catch (error) {
      toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const problem = viewNameError(name);
    if (problem) {
      setNameError(
        problem === 'empty'
          ? t('admin.saved_views.name_empty')
          : t('admin.saved_views.name_long', { max: VIEW_NAME_MAX }),
      );
      return;
    }
    // Private, with the directory's columns (it has no column chooser); sharing is P-0700.
    const body = {
      module: DIRECTORY_MODULE,
      name: name.trim(),
      query: viewQuery(search),
      columns: [],
      shared_role_id: null,
    };
    void write(
      async () => {
        const made = await key.run(body, (header) =>
          call(api.POST('/admin/v1/saved-views', { params: { header }, body })),
        );
        setChosen(made.id);
      },
      t('admin.saved_views.saved', { name: body.name }),
    );
  };

  const update = (view: AdminSavedView) => {
    const body = { query: viewQuery(search) };
    void write(
      () =>
        key.run({ id: view.id, ...body }, (header) =>
          call(
            api.PATCH('/admin/v1/saved-views/{view_id}', {
              params: {
                path: { view_id: view.id },
                header: { ...header, 'if-match': `"${view.version}"` },
              },
              body,
            }),
          ),
        ),
      t('admin.saved_views.updated', { name: view.name }),
    );
  };

  const remove = (view: AdminSavedView) =>
    void write(
      async () => {
        await key.run({ id: view.id, delete: true }, (header) =>
          call(
            api.DELETE('/admin/v1/saved-views/{view_id}', {
              params: {
                path: { view_id: view.id },
                header: { ...header, 'if-match': `"${view.version}"` },
              },
            }),
          ),
        );
        setChosen('');
      },
      t('admin.saved_views.deleted', { name: view.name }),
    );

  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="saved_views">
      <Field label={t('admin.saved_views.label')}>
        {(control) => (
          <Select
            {...control}
            value={chosen}
            disabled={views.isError}
            onChange={(event) => {
              const view = items.find((item) => item.id === event.target.value);
              setChosen(event.target.value);
              if (view) onApply(searchOfView(view.query));
            }}
            data-testid="saved_views.select"
          >
            <option value="">{t('admin.saved_views.none')}</option>
            {own.map((view) => (
              <option key={view.id} value={view.id}>
                {view.name}
              </option>
            ))}
            {shared.length > 0 ? (
              <optgroup label={t('admin.saved_views.shared_group')}>
                {shared.map((view) => (
                  <option key={view.id} value={view.id}>
                    {view.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </Select>
        )}
      </Field>
      <Button
        variant="secondary"
        size="compact"
        disabled={!online}
        onClick={() => {
          setName('');
          setNameError(undefined);
          setDialog({ kind: 'save' });
        }}
        data-testid="saved_views.save"
      >
        {t('admin.saved_views.save')}
      </Button>
      {editable ? (
        <>
          <Button
            variant="secondary"
            size="compact"
            disabled={!online || !changed || busy}
            onClick={() => update(current)}
            data-testid="saved_views.update"
          >
            {t('admin.saved_views.update')}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            disabled={!online}
            onClick={() => setDialog({ kind: 'delete', view: current })}
            data-testid="saved_views.delete"
          >
            {t('admin.saved_views.delete')}
          </Button>
        </>
      ) : null}
      {current?.shared ? (
        <span className="text-body-sm text-fg-2" data-testid="saved_views.shared_note">
          {t('admin.saved_views.shared_note')}
        </span>
      ) : null}
      {views.isError ? (
        <span className="text-body-sm text-fg-2">{t('admin.saved_views.load_failed')}</span>
      ) : null}
      <ConfirmDialog
        open={dialog?.kind === 'save'}
        onOpenChange={(next) => {
          if (!next && !busy) setDialog(undefined);
        }}
        title={t('admin.saved_views.save_title')}
        description={t('admin.saved_views.save_body')}
        labels={{ confirm: t('admin.saved_views.save'), cancel: t('admin.common.cancel') }}
        busy={busy}
        onConfirm={save}
      >
        <Field
          label={t('admin.saved_views.name')}
          required
          requirement={t('admin.common.required')}
          {...(nameError ? { error: nameError } : {})}
        >
          {(control) => (
            <TextInput
              {...control}
              value={name}
              maxLength={VIEW_NAME_MAX}
              onChange={(event) => {
                setName(event.target.value);
                setNameError(undefined);
              }}
              data-testid="saved_views.name"
            />
          )}
        </Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(next) => {
          if (!next && !busy) setDialog(undefined);
        }}
        title={t('admin.saved_views.delete_title')}
        description={
          dialog?.kind === 'delete'
            ? t('admin.saved_views.delete_body', { name: dialog.view.name })
            : ''
        }
        destructive
        labels={{ confirm: t('admin.saved_views.delete'), cancel: t('admin.common.cancel') }}
        busy={busy}
        onConfirm={() => {
          if (dialog?.kind === 'delete') remove(dialog.view);
        }}
      />
    </div>
  );
}
