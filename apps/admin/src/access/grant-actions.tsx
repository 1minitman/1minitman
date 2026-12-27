import {
  Button,
  ConfirmDialog,
  DetailDrawer,
  Field,
  Notice,
  Select,
  TextInput,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { t, type MessageKey } from '../lib/i18n';
import {
  CASE_KINDS,
  LIMITS,
  adminName,
  dayOf,
  endOfDay,
  extendsGrant,
  grantBlock,
  grantBody,
  grantErrors,
  GRANT_SCOPES,
  grantScopes,
  queueName,
  sortRoles,
  type Grant,
  type GrantDraft,
  type GrantField,
  type GrantScope,
  type Role,
} from '../lib/rbac';
import {
  grantsQuery,
  roleQuery,
  rolesQuery,
  useAdminNames,
  useCityNames,
  useHolds,
} from './rbac-queries';
import { ErrorSummary, ReasonField, SentNotices, useSent, type SentRequest } from './rbac-ui';
import { refusalMessage, useRbacWrites } from './rbac-writes';

// The grant writes of A05 (MOD-01-ADM-03b), board A05f: the "Grant a role" drawer, and the
// Revoke and Extend dialogs (built from the A01 ConfirmDialog, GAP-MOD01-40 point 11). Each is a
// request for a second admin. Nobody changes their own grants (rule 28); a role at its holder
// limit is refused before asking (rule 5).

const FIELD_ID: Record<GrantField, string> = {
  admin: 'gf-admin',
  role: 'gf-role',
  scope_value: 'gf-value',
  ends: 'gf-ends',
  reason: 'gf-reason',
};
const SCOPE_LABEL: Record<GrantScope, MessageKey> = {
  global: 'admin.grant.scope_global',
  country: 'admin.rbac.scope_word.country',
  city: 'admin.rbac.scope_word.city',
  queue: 'admin.rbac.scope_word.queue',
};
const SUPER_ADMIN = 'super_admin';

const tomorrow = () => dayOf(Date.now() + 86_400_000);

/** The "Grant a role" drawer. `roleId` opens it with the role chosen ("Grant to an admin"). */
export function GrantDrawer({
  open,
  roleId: startRole,
  onClose,
}: {
  open: boolean;
  roleId?: string;
  onClose: () => void;
}) {
  return (
    <DetailDrawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('admin.grant.title')}
      closeLabel={t('admin.common.close')}
      data-testid="grant.drawer"
    >
      {open ? (
        <GrantForm key={startRole ?? ''} startRole={startRole ?? ''} onClose={onClose} />
      ) : null}
    </DetailDrawer>
  );
}

function GrantForm({ startRole, onClose }: { startRole: string; onClose: () => void }) {
  const { me } = useHolds();
  const { admins, names } = useAdminNames();
  const roles = useQuery(rolesQuery);
  const writes = useRbacWrites();
  const { sent, add } = useSent();
  const [draft, setDraft] = useState<GrantDraft>({
    adminId: '',
    roleId: startRole,
    scope: 'global',
    scopeValue: '',
    ends: '',
    reason: '',
  });
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const [refusal, setRefusal] = useState<string>();
  const role = useQuery({ ...roleQuery(draft.roleId), enabled: draft.roleId !== '' });
  const holders = useQuery({
    ...grantsQuery({ role_id: draft.roleId, status: 'live' }),
    enabled: draft.roleId !== '',
  });
  const cities = useCityNames(draft.scope === 'city');

  const listed = sortRoles((roles.data?.items ?? []).filter((item) => item.archived_at === null));
  const chosen: Role | undefined = listed.find((item) => item.id === draft.roleId);
  const scopes = role.data ? grantScopes(role.data.permissions) : (['global'] as const);
  const holderIds = (holders.data?.items ?? []).map((grant) => grant.admin_id);
  const others = holderIds.filter((id) => id !== draft.adminId);
  const endRequired = chosen?.key === SUPER_ADMIN && others.length > 0;
  const block = grantBlock({ meId: me?.admin.id, adminId: draft.adminId, role: chosen, holderIds });
  const errors = grantErrors(draft, { endRequired });
  const done = sent.length > 0;
  const errorOf = (field: GrantField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const update = (patch: Partial<GrantDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = () => {
    setTried(true);
    setRefusal(undefined);
    if (done || block || writes.isPending) return;
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    writes.mutate([{ op: 'grant', body: grantBody(draft) }], {
      onSuccess: (result) => {
        add(result.sent);
        if (result.failure !== undefined && !result.cancelled) {
          setRefusal(refusalMessage(result.failure, 'grant'));
        }
      },
    });
  };

  const people = admins.filter((admin) => admin.status === 'active' || admin.status === 'invited');
  const holderNames = new Intl.ListFormat('en-GB').format(others.map((id) => adminName(id, names)));

  return (
    <div ref={summaryScope} className="flex flex-col gap-4" data-testid="grant.form">
      {tried && errors.length > 0 ? (
        <ErrorSummary
          focused
          errors={errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))}
        />
      ) : null}
      <Field
        id={FIELD_ID.admin}
        label={t('admin.grant.admin')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('admin')}
      >
        {(control) => (
          <Select
            {...control}
            value={draft.adminId}
            onChange={(event) => update({ adminId: event.target.value })}
            data-testid="grant.admin"
          >
            <option value="">{t('admin.grant.choose_admin')}</option>
            {people.map((admin) => (
              <option key={admin.id} value={admin.id}>
                {admin.id === me?.admin.id
                  ? t('admin.grant.you', { name: admin.display_name })
                  : admin.display_name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field
        id={FIELD_ID.role}
        label={t('admin.grant.role')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('role')}
      >
        {(control) => (
          <Select
            {...control}
            value={draft.roleId}
            onChange={(event) =>
              update({ roleId: event.target.value, scope: 'global', scopeValue: '' })
            }
            data-testid="grant.role"
          >
            <option value="">{t('admin.grant.choose_role')}</option>
            {listed.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <ScopeChoice
        name="grant-scope"
        scopes={scopes}
        value={draft.scope}
        onChange={(scope) => update({ scope, scopeValue: '' })}
        roleName={chosen?.name}
        testId="grant.scope"
      />
      {draft.scope === 'global' ? null : (
        <ScopeValue
          id={FIELD_ID.scope_value}
          testId="grant.value"
          scope={draft.scope}
          value={draft.scopeValue}
          onChange={(scopeValue) => update({ scopeValue })}
          error={errorOf('scope_value')}
          cities={cities}
        />
      )}
      <Field
        id={FIELD_ID.ends}
        label={t('admin.grant.ends')}
        requirement={t(endRequired ? 'admin.common.required' : 'admin.common.optional')}
        required={endRequired}
        hint={t(endRequired ? 'admin.grant.ends_second_super' : 'admin.grant.ends_hint')}
        error={errorOf('ends')}
        className="w-64"
      >
        {(control) => (
          <TextInput
            {...control}
            type="date"
            min={tomorrow()}
            value={draft.ends}
            onChange={(event) => update({ ends: event.target.value })}
            data-testid="grant.ends"
          />
        )}
      </Field>
      {block ? (
        <Notice
          tone="error"
          title={
            block === 'self'
              ? t('admin.grant.self_title')
              : t('admin.grant.full_title', {
                  role: chosen?.name ?? '',
                  max: chosen?.max_holders ?? 0,
                })
          }
        >
          <span data-testid="grant.block">
            {block === 'self'
              ? t('admin.grant.self_body')
              : t('admin.grant.full_body', { admins: holderNames })}
          </span>
        </Notice>
      ) : null}
      <ReasonField
        id={FIELD_ID.reason}
        value={draft.reason}
        onChange={(reason) => update({ reason })}
        error={errorOf('reason')}
      />
      {refusal ? <Notice tone="error" title={refusal} /> : null}
      <SentNotices sent={sent} />
      {done ? <p className="text-body-sm">{t('admin.grant.starts_on_approval')}</p> : null}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} data-testid="grant.cancel">
          {t(done ? 'admin.common.close' : 'admin.common.cancel')}
        </Button>
        {done ? null : (
          <Button
            onClick={submit}
            loading={writes.isPending}
            aria-disabled={block !== undefined || undefined}
            aria-describedby={block ? 'grant-why' : undefined}
            data-testid="grant.send"
          >
            {t('admin.rbac.send_for_approval')}
          </Button>
        )}
      </div>
      {block ? (
        <p id="grant-why" className="text-body-sm text-fg-2">
          {t('admin.grant.why_off')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * "Limit to": the four scope kinds, those the role's permissions do not allow shown but off
 * ([ADM A06]: a role is granted only in a scope one of its permissions allows, rule 29).
 */
export function ScopeChoice({
  name,
  scopes,
  value,
  onChange,
  roleName,
  testId,
  legend = t('admin.grant.limit_to'),
}: {
  name: string;
  scopes: readonly GrantScope[];
  value: GrantScope;
  onChange: (scope: GrantScope) => void;
  /** The chosen role's name, to say when it can only be granted everywhere. */
  roleName?: string;
  testId: string;
  legend?: string;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-body-sm font-bold">{legend}</legend>
      <div className="flex flex-wrap gap-2" data-testid={testId}>
        {GRANT_SCOPES.map((kind) => {
          const allowed = scopes.includes(kind);
          return (
            <label
              key={kind}
              className={`inline-flex h-10 items-center gap-2 rounded-sm border px-3.5 text-body-sm font-bold ${
                allowed ? 'border-border-strong' : 'border-dashed border-border text-fg-2'
              }`}
            >
              <input
                type="radio"
                name={name}
                value={kind}
                checked={value === kind}
                disabled={!allowed}
                onChange={() => onChange(kind)}
              />
              {t(SCOPE_LABEL[kind])}
            </label>
          );
        })}
      </div>
      <p className="text-body-sm text-fg-2">
        {scopes.length === 1 && roleName
          ? t('admin.grant.scope_only_everywhere', { role: roleName })
          : t('admin.grant.scope_help')}
      </p>
    </fieldset>
  );
}

/** The country, city or queue a grant is limited to. */
export function ScopeValue({
  id,
  testId,
  scope,
  value,
  onChange,
  error,
  cities,
}: {
  id: string;
  testId: string;
  scope: Exclude<GrantScope, 'global'>;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  cities: ReturnType<typeof useCityNames>;
}) {
  return (
    <Field
      id={id}
      label={t(SCOPE_LABEL[scope])}
      requirement={t('admin.common.required')}
      required
      hint={scope === 'country' ? t('admin.grant.country_hint') : undefined}
      error={error}
    >
      {(control) =>
        scope === 'queue' ? (
          <Select
            {...control}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            data-testid={testId}
          >
            <option value="">{t('admin.grant.choose_queue')}</option>
            {CASE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {queueName(kind)}
              </option>
            ))}
          </Select>
        ) : scope === 'city' && cities.allowed ? (
          <Select
            {...control}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            data-testid={testId}
          >
            <option value="">{t('admin.grant.choose_city')}</option>
            {cities.cities.map((city) => (
              <option key={city.id} value={String(city.id)}>
                {city.name}, {city.country}
              </option>
            ))}
          </Select>
        ) : (
          <TextInput
            {...control}
            value={value}
            maxLength={scope === 'country' ? 2 : 100}
            autoCapitalize={scope === 'country' ? 'characters' : 'none'}
            className={scope === 'country' ? 'font-code uppercase' : 'font-code'}
            onChange={(e) =>
              onChange(scope === 'country' ? e.target.value.toUpperCase() : e.target.value)
            }
            data-testid={testId}
          />
        )
      }
    </Field>
  );
}

type GrantTarget = { grant: Grant; action: 'revoke' | 'extend'; who: string; role: string };

/** The state of the Revoke / Extend dialog of a page. */
export const useGrantDialog = () => {
  const [target, setTarget] = useState<GrantTarget>();
  return { target, open: setTarget, close: () => setTarget(undefined) };
};

/** Revoke or extend a grant: a reason (and a later end date), then a request. */
export function GrantDialog({
  target,
  onClose,
  onSent,
}: {
  target: GrantTarget | undefined;
  onClose: () => void;
  onSent: (sent: readonly SentRequest[]) => void;
}) {
  const writes = useRbacWrites();
  const toast = useToast();
  const [day, setDay] = useState('');
  const [dayError, setDayError] = useState<string>();
  const [wasOpen, setWasOpen] = useState<GrantTarget>();
  if (target !== wasOpen) {
    setWasOpen(target);
    setDay('');
    setDayError(undefined);
  }
  const extend = target?.action === 'extend';
  const values = { role: target?.role ?? '', admin: target?.who ?? '' };
  return (
    <ConfirmDialog
      open={target !== undefined}
      onOpenChange={(open) => {
        if (!open && !writes.isPending) onClose();
      }}
      title={t(extend ? 'admin.grant.extend_title' : 'admin.grant.revoke_title', values)}
      description={t(extend ? 'admin.grant.extend_body' : 'admin.grant.revoke_body', {
        ...values,
        ends: target?.grant.expires_at ? dayOf(target.grant.expires_at) : '',
      })}
      note={t('admin.rbac.approval_note')}
      destructive={!extend}
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{ confirm: t('admin.rbac.send_for_approval'), cancel: t('admin.common.cancel') }}
      busy={writes.isPending}
      onConfirm={(reason) => {
        if (!target) return;
        if (extend && !extendsGrant(day, target.grant.expires_at)) {
          setDayError(t('admin.grant.error_extend'));
          return;
        }
        const write =
          target.action === 'extend'
            ? {
                op: 'extend' as const,
                grantId: target.grant.id,
                body: { expires_at: endOfDay(day), reason },
              }
            : { op: 'revoke' as const, grantId: target.grant.id, body: { reason } };
        writes.mutate([write], {
          onSuccess: (result) => {
            if (result.cancelled) return;
            onClose();
            if (result.failure === undefined) onSent(result.sent);
            else toast.show({ tone: 'error', message: refusalMessage(result.failure, write.op) });
          },
        });
      }}
    >
      {extend ? (
        <Field
          label={t('admin.grant.new_end')}
          requirement={t('admin.common.required')}
          required
          error={dayError}
        >
          {(control) => (
            <TextInput
              {...control}
              type="date"
              min={
                target?.grant.expires_at
                  ? dayOf(Date.parse(target.grant.expires_at) + 86_400_000)
                  : tomorrow()
              }
              value={day}
              onChange={(event) => setDay(event.target.value)}
              data-testid="grant.extend-date"
            />
          )}
        </Field>
      ) : null}
    </ConfirmDialog>
  );
}
