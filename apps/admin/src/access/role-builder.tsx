import {
  Button,
  Checkbox,
  Field,
  Notice,
  StatusBadge,
  TextArea,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import {
  LIMITS,
  adminName,
  builderRequests,
  requestKey,
  unsentRequests,
  domainName,
  draftErrors,
  groupByDomain,
  heldRoleKeys,
  neededBy,
  setChange,
  suggestKey,
  togglePermission,
  withDependencies,
  type BuilderMode,
  type DraftField,
  type Permission,
  type RoleDetail,
  type RoleDraft,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { grantsQuery, useAdminNames, useHolds } from './rbac-queries';
import { ErrorSummary, ReasonField, SentNotices, accessCrumbs, useSent } from './rbac-ui';
import { refusalMessage, useRbacWrites } from './rbac-writes';

// Admin spec A05 role builder (MOD-01-ADM-03b), board A05c: a new role, a copy of one, or an
// edit of a custom role. The checklist ticks each permission's dependencies with it and keeps
// them ticked while needed; a save sends what GAP-MOD01-40 points 1 and 2 decided.

export type BuilderKind = 'new' | 'clone' | 'edit';

/** The builder's title and crumbs over a note, when it cannot be used here. */
export function BuilderNote({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <PageHeader
        title={title}
        crumbs={accessCrumbs(
          { label: t('admin.nav.access_roles'), to: '/access/roles' },
          { label: title },
        )}
      />
      {children}
    </>
  );
}

const FIELD_ID: Record<DraftField, string> = {
  name: 'rb-name',
  key: 'rb-key',
  description: 'rb-desc',
  max_holders: 'rb-max',
  permissions: 'rb-perms',
  reason: 'rb-reason',
};

export function RoleBuilder({
  kind,
  role,
  catalogue,
}: {
  kind: BuilderKind;
  /** The role copied (clone) or changed (edit). */
  role?: RoleDetail;
  catalogue: readonly Permission[];
}) {
  const { me } = useHolds();
  const { names } = useAdminNames();
  const writes = useRbacWrites();
  const { sent, add } = useSent();
  const startPermissions = useMemo(
    () => new Set(role ? role.permissions.map((item) => item.key) : []),
    [role],
  );
  const [draft, setDraft] = useState<RoleDraft>(() => ({
    name: kind === 'edit' && role ? role.name : '',
    key: kind === 'edit' && role ? role.key : '',
    description: kind === 'edit' && role ? role.description : '',
    maxHolders: kind === 'edit' && role?.max_holders != null ? String(role.max_holders) : '',
    permissions: startPermissions,
    reason: '',
  }));
  const [keyTouched, setKeyTouched] = useState(kind === 'edit');
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const [refusal, setRefusal] = useState<string>();
  const [search, setSearch] = useState('');
  const summaryRef = useRef<HTMLDivElement>(null);

  const holdsRole = kind === 'edit' && role !== undefined && heldRoleKeys(me?.roles).has(role.key);
  const retired = kind === 'edit' && role?.archived_at != null;
  const permissionsLocked = holdsRole || retired;
  // The changes already sent: after a partial send, only the rest goes again.
  const [sentKeys, setSentKeys] = useState<ReadonlySet<string>>(new Set());

  const mode: BuilderMode =
    kind === 'edit' && role
      ? {
          kind: 'edit',
          roleId: role.id,
          name: role.name,
          description: role.description,
          maxHolders: role.max_holders,
          permissions: [...startPermissions],
        }
      : kind === 'clone' && role
        ? { kind: 'clone', sourceId: role.id, permissions: [...startPermissions] }
        : { kind: 'new' };

  const errors = draftErrors(draft, { checkKey: kind !== 'edit' });
  const planned = errors.length === 0 ? builderRequests(mode, draft) : [];
  const requests = unsentRequests(planned, sentKeys);
  const done = sent.length > 0 && requests.length === 0;
  const unchanged = kind === 'edit' && errors.length === 0 && planned.length === 0;
  const errorOf = (field: DraftField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const change = setChange(startPermissions, draft.permissions);
  const byKey = new Map(catalogue.map((item) => [item.key, item]));
  const label = (key: string) => byKey.get(key)?.description ?? key;

  const update = (patch: Partial<RoleDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = () => {
    setTried(true);
    setRefusal(undefined);
    if (done || writes.isPending) return;
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    if (unchanged) {
      summaryRef.current?.focus();
      return;
    }
    writes.mutate(requests, {
      onSuccess: (result) => {
        add(result.sent);
        const accepted = requests.slice(0, result.sent.length).map(requestKey);
        setSentKeys((before) => new Set([...before, ...accepted]));
        if (result.failure !== undefined && !result.cancelled) {
          setRefusal(refusalMessage(result.failure, requests[result.sent.length]?.op ?? 'create'));
        }
      },
    });
  };

  const title =
    kind === 'edit' && role
      ? t('admin.builder.title_edit', { role: role.name })
      : t('admin.builder.title_new');
  const description =
    kind === 'clone' && role
      ? t('admin.builder.lead_clone', { role: role.name })
      : kind === 'edit'
        ? t('admin.builder.lead_edit')
        : t('admin.builder.lead_new');
  const why = done
    ? t('admin.builder.why_sent')
    : tried && errors.length > 0
      ? t('admin.builder.why_errors', { count: errors.length })
      : t('admin.builder.why');

  return (
    <>
      <PageHeader
        title={title}
        description={description}
        crumbs={accessCrumbs(
          { label: t('admin.nav.access_roles'), to: '/access/roles' },
          { label: title },
        )}
        actions={
          <Button
            onClick={submit}
            loading={writes.isPending}
            aria-disabled={done || undefined}
            aria-describedby="rb-why"
            data-testid="builder.send"
          >
            {t('admin.rbac.send_for_approval')}
          </Button>
        }
      />
      <div className="grid gap-7 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <div ref={summaryRef} tabIndex={-1} className="outline-none">
            {/* P-1080 (TRX-856): the summary is focused, not also an alert, so it is read once. */}
            <div ref={summaryScope}>
              {tried && errors.length > 0 ? (
                <ErrorSummary
                  focused
                  errors={errors.map((error) => ({
                    id: FIELD_ID[error.field],
                    message: t(error.message),
                  }))}
                />
              ) : unchanged && tried ? (
                // P-1080 (TRX-856): shown by Send, so `live` (not a live region by default).
                <Notice tone="warning" live title={t('admin.builder.unchanged')} />
              ) : null}
            </div>
          </div>
          {refusal ? (
            <Notice tone="error" title={refusal}>
              <span data-testid="builder.refusal" />
            </Notice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id={FIELD_ID.name}
              label={t('admin.builder.name')}
              requirement={t('admin.common.required')}
              required
              error={errorOf('name')}
              counter={{ value: draft.name, max: LIMITS.name.max }}
            >
              {(control) => (
                <TextInput
                  {...control}
                  value={draft.name}
                  autoComplete="off"
                  onChange={(event) =>
                    update({
                      name: event.target.value,
                      ...(keyTouched ? {} : { key: suggestKey(event.target.value) }),
                    })
                  }
                  data-testid="builder.name"
                />
              )}
            </Field>
            <Field
              id={FIELD_ID.key}
              label={t('admin.builder.key')}
              requirement={kind === 'edit' ? undefined : t('admin.common.required')}
              required={kind !== 'edit'}
              hint={t(kind === 'edit' ? 'admin.builder.key_fixed' : 'admin.builder.key_hint')}
              error={errorOf('key')}
            >
              {(control) => (
                <TextInput
                  {...control}
                  className="font-code"
                  value={draft.key}
                  readOnly={kind === 'edit'}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(event) => {
                    setKeyTouched(true);
                    update({ key: event.target.value });
                  }}
                  data-testid="builder.key"
                />
              )}
            </Field>
          </div>
          <Field
            id={FIELD_ID.description}
            label={t('admin.builder.description')}
            requirement={t('admin.common.required')}
            required
            error={errorOf('description')}
            counter={{ value: draft.description, max: LIMITS.description.max }}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={2}
                value={draft.description}
                onChange={(event) => update({ description: event.target.value })}
                data-testid="builder.description"
              />
            )}
          </Field>
          <Field
            id={FIELD_ID.max_holders}
            label={t('admin.builder.max_holders')}
            requirement={t('admin.common.optional')}
            hint={t('admin.builder.max_holders_hint')}
            error={errorOf('max_holders')}
            className="w-56"
          >
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                value={draft.maxHolders}
                onChange={(event) => update({ maxHolders: event.target.value })}
                data-testid="builder.max"
              />
            )}
          </Field>
          <PermissionChecklist
            catalogue={catalogue}
            selected={draft.permissions}
            start={startPermissions}
            locked={permissionsLocked}
            lockedNote={
              holdsRole
                ? t('admin.builder.held_note')
                : retired
                  ? t('admin.builder.retired_note')
                  : undefined
            }
            search={search}
            onSearch={setSearch}
            error={errorOf('permissions')}
            onChange={(permissions) => update({ permissions })}
          />
        </div>
        <aside
          aria-label={t('admin.builder.preview')}
          className="flex h-fit flex-col gap-4 rounded-sm border border-border bg-bg p-5 lg:sticky lg:top-4"
        >
          <h2 className="text-body font-bold">{t('admin.builder.preview')}</h2>
          <SentNotices sent={sent} />
          <ul className="flex flex-col gap-1.5 text-body-sm" data-testid="builder.diff">
            {change.added.map((key) => (
              <li key={key} className="flex gap-2">
                <span aria-hidden className="font-code">
                  +
                </span>
                <span>
                  <strong>{t('admin.builder.adds')}</strong> {label(key)}
                </span>
              </li>
            ))}
            {change.removed.map((key) => (
              <li key={key} className="flex gap-2">
                <span aria-hidden className="font-code">
                  −
                </span>
                <span>
                  <strong>{t('admin.builder.removes')}</strong> {label(key)}
                </span>
              </li>
            ))}
            {change.added.length + change.removed.length === 0 ? (
              <li className="text-fg-2">
                {kind === 'new'
                  ? t('admin.builder.none_yet')
                  : t('admin.builder.same_as', { role: role?.name ?? '' })}
              </li>
            ) : null}
          </ul>
          {kind === 'edit' && role ? (
            <Affected roleId={role.id} names={names} />
          ) : (
            <p className="text-body-sm">{t('admin.builder.affects_nobody')}</p>
          )}
          <ReasonField
            id={FIELD_ID.reason}
            value={draft.reason}
            onChange={(reason) => update({ reason })}
            error={errorOf('reason')}
          />
          <p id="rb-why" className="text-body-sm text-fg-2">
            {why}
          </p>
        </aside>
      </div>
    </>
  );
}

/** "Affects: …": who holds the role now, as an edit changes what they can do. */
function Affected({ roleId, names }: { roleId: string; names: ReadonlyMap<string, string> }) {
  const live = useQuery(grantsQuery({ role_id: roleId, status: 'live' }));
  const ids = [...new Set((live.data?.items ?? []).map((grant) => grant.admin_id))];
  if (live.isPending) return null;
  return (
    <p className="text-body-sm" data-testid="builder.affects">
      {ids.length === 0
        ? t('admin.builder.affects_none')
        : t('admin.builder.affects', {
            admins: new Intl.ListFormat('en-GB').format(ids.map((id) => adminName(id, names))),
          })}
    </p>
  );
}

/** The permissions, grouped by domain, with search, "Select all in group" and dependency notes. */
function PermissionChecklist({
  catalogue,
  selected,
  start,
  locked,
  lockedNote,
  search,
  onSearch,
  error,
  onChange,
}: {
  catalogue: readonly Permission[];
  selected: ReadonlySet<string>;
  start: ReadonlySet<string>;
  locked: boolean;
  lockedNote?: string;
  search: string;
  onSearch: (value: string) => void;
  error?: string;
  onChange: (next: ReadonlySet<string>) => void;
}) {
  const searchId = useId();
  const needle = search.trim().toLowerCase();
  const shown = catalogue.filter(
    (item) =>
      needle === '' || item.key.includes(needle) || item.description.toLowerCase().includes(needle),
  );
  const byKey = new Map(catalogue.map((item) => [item.key, item]));
  const label = (key: string) => byKey.get(key)?.description ?? key;

  return (
    <section
      id="rb-perms"
      tabIndex={-1}
      aria-labelledby="rb-perms-title"
      className="rounded-sm border border-border p-5"
      data-testid="builder.permissions"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="rb-perms-title" className="text-body font-bold">
          {t('admin.builder.permissions')}
        </h2>
        <span className="rounded-sm bg-sunken px-1.5 text-caption font-bold">
          {t('admin.builder.selected', { count: selected.size })}
        </span>
        <TextInput
          id={searchId}
          aria-label={t('admin.permissions.search')}
          placeholder={t('admin.permissions.search')}
          leading={<Search aria-hidden focusable={false} className="size-4" />}
          frameClassName="ml-auto w-64"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          data-testid="builder.search"
        />
      </div>
      {lockedNote ? <Notice className="mt-3" title={lockedNote} /> : null}
      {error ? (
        <p
          className="mt-3 text-body-sm font-bold text-error"
          data-testid="builder.permissions-error"
        >
          {error}
        </p>
      ) : null}
      {groupByDomain(shown).map((group) => {
        const keys = group.items.map((item) => item.key);
        const all = keys.every((key) => selected.has(key));
        return (
          <fieldset key={group.domain} className="mt-4" disabled={locked}>
            <legend className="flex w-full items-center gap-2 font-bold">
              {domainName(group.domain)}
              {locked || all ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  onClick={() => onChange(withDependencies([...selected, ...keys], catalogue))}
                  data-testid="builder.select-group"
                >
                  {t('admin.builder.select_group', { group: domainName(group.domain) })}
                </Button>
              )}
            </legend>
            <ul>
              {group.items.map((item) => {
                const on = selected.has(item.key);
                const needers = on ? neededBy(item.key, selected, catalogue) : [];
                const added = on && !start.has(item.key);
                const deps = item.depends_on.filter((key) => selected.has(key));
                const note =
                  needers.length > 0
                    ? t('admin.builder.needed_by', { permission: label(needers[0] ?? '') })
                    : added && deps.length > 0
                      ? t('admin.builder.needs', { permission: label(deps[0] ?? '') })
                      : on && item.is_sensitive
                        ? t('admin.builder.sensitive')
                        : undefined;
                return (
                  <li
                    key={item.key}
                    className="flex items-center justify-between gap-3 border-b border-border py-2"
                  >
                    <label className="flex min-w-0 items-start gap-2.5" title={item.key}>
                      <Checkbox
                        checked={on}
                        disabled={locked || needers.length > 0}
                        onChange={() => onChange(togglePermission(selected, item.key, catalogue))}
                        data-testid={`builder.permission.${item.key}`}
                      />
                      <span className="flex flex-col">
                        <span className="font-bold">{item.description}</span>
                        {note ? <span className="text-caption text-fg-2">{note}</span> : null}
                      </span>
                    </label>
                    <span className="flex shrink-0 gap-1">
                      {item.requires_approval ? (
                        <StatusBadge form="solid">{t('admin.rbac.flag_approval')}</StatusBadge>
                      ) : null}
                      {item.requires_reauth ? (
                        <StatusBadge>{t('admin.rbac.flag_reauth')}</StatusBadge>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        );
      })}
    </section>
  );
}
