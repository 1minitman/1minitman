import {
  Button,
  Field,
  Notice,
  TextInput,
  useGroupError,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { adminRefusal, useAdminWrite } from '../access/admin-actions';
import { ScopeChoice, ScopeValue } from '../access/grant-actions';
import { grantsQuery, roleQuery, rolesQuery, useCityNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  accessCrumbs,
  useSent,
} from '../access/rbac-ui';
import { isStepUpCancelled } from '../auth/step-up';
import {
  inviteBody,
  inviteErrors,
  limitOf,
  type InviteDraft,
  type InviteError,
  type InviteField,
} from '../lib/admin-writes';
import { t } from '../lib/i18n';
import {
  dayOf,
  grantScopes,
  sortRoles,
  type GrantLimit,
  type GrantScope,
  type Role,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A08 `/access/admins/invite` (MOD-01-ADM-06b): full name, display name, work e-mail,
// one or more roles and a reason; a request a second admin approves (rule 7). Each chosen role
// takes a scope and an end as "Grant a role" does (GAP-MOD01-52, P-0315): only the kinds its
// permissions allow ([ADM A06], rule 29), and an end when someone else holds Super admin (rule 5).
// The staff domains are the API's to check (`admin.allowed_email_domains`, rule 45).

export const Route = createFileRoute('/access/admins/invite')({ component: InvitePage });

const FIELD_ID: Record<Exclude<InviteField, 'scope_value' | 'ends'>, string> = {
  full_name: 'ai-full',
  display_name: 'ai-display',
  email: 'ai-email',
  roles: 'ai-roles',
  reason: 'ai-reason',
};
const SUPER_ADMIN = 'super_admin';

/** The id of a field: a role's scope value and end are one per role. */
const fieldId = ({ field, roleId }: Pick<InviteError, 'field' | 'roleId'>) =>
  field === 'scope_value' || field === 'ends' ? `ai-${field}-${roleId ?? ''}` : FIELD_ID[field];

const tomorrow = () => dayOf(Date.now() + 86_400_000);

const EMPTY: InviteDraft = {
  fullName: '',
  displayName: '',
  email: '',
  roleIds: [],
  limits: {},
  reason: '',
};

function InvitePage() {
  const { me, holds } = useHolds();
  const crumbs = accessCrumbs(
    { label: t('admin.admins.title'), to: '/access/admins' },
    { label: t('admin.admins.invite_title') },
  );
  const header = <PageHeader title={t('admin.admins.invite_title')} crumbs={crumbs} />;
  if (me && !holds('admins.manage')) {
    return (
      <>
        {header}
        <div data-testid="invite.denied">
          <Notice tone="info" title={t('admin.admins.invite_denied')} />
        </div>
      </>
    );
  }
  return (
    <>
      {header}
      <InviteForm />
    </>
  );
}

function InviteForm() {
  const roles = useQuery(rolesQuery);
  const write = useAdminWrite();
  const { sent, add } = useSent();
  const [draft, setDraft] = useState<InviteDraft>(EMPTY);
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const [refusal, setRefusal] = useState<string>();
  // Each chosen role's permissions, for the scopes it allows.
  const details = useQueries({ queries: draft.roleIds.map((roleId) => roleQuery(roleId)) });
  const superRole = roles.data?.items.find((role) => role.key === SUPER_ADMIN);
  const superChosen = superRole !== undefined && draft.roleIds.includes(superRole.id);
  const superHolders = useQuery({
    ...grantsQuery({ role_id: superRole?.id ?? '', status: 'live' }),
    enabled: superChosen,
  });
  // The invited admin holds nothing yet: any live grant but break-glass is someone else's.
  const endRequired = new Set<string>(
    superRole && superChosen && (superHolders.data?.items ?? []).some((g) => !g.is_break_glass)
      ? [superRole.id]
      : [],
  );
  const errors = inviteErrors(draft, { endRequired });
  const done = sent.length > 0;
  const errorOf = (field: InviteField, roleId?: string) => {
    const found = errors.find((error) => error.field === field && error.roleId === roleId);
    return tried && found ? t(found.message) : undefined;
  };
  // P-1079 (TRX-855): the roles error is tied to the roles group, as well as its hint.
  const rolesError = useGroupError(errorOf('roles'));
  const update = (patch: Partial<InviteDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const setLimit = (roleId: string, patch: Partial<GrantLimit>) =>
    setDraft((current) => ({
      ...current,
      limits: { ...current.limits, [roleId]: { ...limitOf(current, roleId), ...patch } },
    }));
  const scopesOf = (roleId: string): readonly GrantScope[] => {
    const detail = details[draft.roleIds.indexOf(roleId)]?.data;
    return detail ? grantScopes(detail.permissions) : ['global'];
  };

  if (roles.isPending) return <Loading />;
  if (roles.isError) {
    return (
      <LoadFailed
        title={t('admin.admins.invite_roles_failed')}
        error={roles.error}
        onRetry={() => void roles.refetch()}
      />
    );
  }
  const listed = sortRoles(roles.data.items.filter((role) => role.archived_at === null));

  const submit = () => {
    setTried(true);
    setRefusal(undefined);
    if (done || write.isPending) return;
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    write.mutate(
      { op: 'invite', body: inviteBody(draft) },
      {
        onSuccess: (outcome) => {
          if ('sent' in outcome) add([outcome.sent]);
        },
        onError: (failure) => {
          if (!isStepUpCancelled(failure)) setRefusal(adminRefusal(failure, 'invite'));
        },
      },
    );
  };

  return (
    <div ref={summaryScope} className="flex max-w-2xl flex-col gap-4" data-testid="invite.form">
      {tried && errors.length > 0 ? (
        <ErrorSummary
          focused
          errors={errors.map((error) => ({
            id: fieldId(error),
            message: error.roleId
              ? t('admin.admins.invite_role_error', {
                  role: listed.find((role) => role.id === error.roleId)?.name ?? '',
                  message: t(error.message),
                })
              : t(error.message),
          }))}
        />
      ) : null}
      <Field
        id={FIELD_ID.full_name}
        label={t('admin.admins.fact_full_name')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('full_name')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.fullName}
            autoComplete="off"
            onChange={(event) => update({ fullName: event.target.value })}
            data-testid="invite.full"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.display_name}
        label={t('admin.admins.fact_display_name')}
        requirement={t('admin.common.required')}
        required
        hint={t('admin.admins.display_name_hint')}
        error={errorOf('display_name')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.displayName}
            autoComplete="off"
            onChange={(event) => update({ displayName: event.target.value })}
            data-testid="invite.display"
          />
        )}
      </Field>
      <Field
        id={FIELD_ID.email}
        label={t('admin.admins.invite_email')}
        requirement={t('admin.common.required')}
        required
        hint={t('admin.admins.invite_email_hint')}
        error={errorOf('email')}
      >
        {(control) => (
          <TextInput
            {...control}
            type="email"
            value={draft.email}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => update({ email: event.target.value })}
            data-testid="invite.email"
          />
        )}
      </Field>
      <fieldset
        id={FIELD_ID.roles}
        className="flex flex-col gap-2"
        aria-invalid={rolesError.group['aria-invalid']}
        aria-describedby={[rolesError.group['aria-describedby'], 'ai-roles-hint']
          .filter(Boolean)
          .join(' ')}
        data-testid="invite.roles"
      >
        <legend className="mb-1 text-body-sm font-bold">
          {t('admin.admins.invite_roles')}{' '}
          <span className="font-normal text-fg-2">{t('admin.common.required')}</span>
        </legend>
        <p id="ai-roles-hint" className="text-body-sm text-fg-2">
          {t('admin.admins.invite_roles_hint')}
        </p>
        {listed.map((role) => {
          const chosen = draft.roleIds.includes(role.id);
          return (
            <div key={role.id} className="flex flex-col gap-2">
              <label className="inline-flex items-center gap-2 text-body">
                <input
                  type="checkbox"
                  checked={chosen}
                  onChange={(event) =>
                    setDraft((current) => {
                      const { [role.id]: _dropped, ...limits } = current.limits;
                      return {
                        ...current,
                        roleIds: event.target.checked
                          ? [...current.roleIds, role.id]
                          : current.roleIds.filter((id) => id !== role.id),
                        limits,
                      };
                    })
                  }
                />
                {role.name}
              </label>
              {chosen ? (
                <RoleLimit
                  role={role}
                  scopes={scopesOf(role.id)}
                  limit={limitOf(draft, role.id)}
                  onChange={(patch) => setLimit(role.id, patch)}
                  endRequired={endRequired.has(role.id)}
                  errorOf={(field) => errorOf(field, role.id)}
                />
              ) : null}
            </div>
          );
        })}
        {errorOf('roles') ? (
          <p
            id={rolesError.errorId}
            className="text-body-sm font-bold text-error"
            data-testid="invite.roles-error"
          >
            {errorOf('roles')}
          </p>
        ) : null}
      </fieldset>
      <ReasonField
        id={FIELD_ID.reason}
        value={draft.reason}
        onChange={(reason) => update({ reason })}
        error={errorOf('reason')}
      />
      {refusal ? (
        <div data-testid="invite.refusal">
          <Notice tone="error" title={refusal} />
        </div>
      ) : null}
      <SentNotices sent={sent} />
      {done ? <p className="text-body-sm">{t('admin.admins.invite_sent_next')}</p> : null}
      <div className="flex justify-end gap-2">
        <Button asChild variant="secondary">
          <Link to="/access/admins" data-testid="invite.back">
            {t(done ? 'admin.admins.back' : 'admin.common.cancel')}
          </Link>
        </Button>
        {done ? null : (
          <Button onClick={submit} loading={write.isPending} data-testid="invite.send">
            {t('admin.rbac.send_for_approval')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** A chosen role's scope and end, under its box: "Grant a role"'s fields, one set per role. */
function RoleLimit({
  role,
  scopes,
  limit,
  onChange,
  endRequired,
  errorOf,
}: {
  role: Role;
  scopes: readonly GrantScope[];
  limit: GrantLimit;
  onChange: (patch: Partial<GrantLimit>) => void;
  endRequired: boolean;
  errorOf: (field: 'scope_value' | 'ends') => string | undefined;
}) {
  const cities = useCityNames(limit.scope === 'city');
  const ends = fieldId({ field: 'ends', roleId: role.id });
  return (
    <div
      className="ml-6 flex flex-col gap-3 border-l border-border pl-4"
      data-testid={`invite.limit.${role.key}`}
    >
      <ScopeChoice
        name={`invite-scope-${role.id}`}
        legend={t('admin.admins.invite_limit_to', { role: role.name })}
        scopes={scopes}
        value={limit.scope}
        onChange={(scope) => onChange({ scope, scopeValue: '' })}
        roleName={role.name}
        testId={`invite.scope.${role.key}`}
      />
      {limit.scope === 'global' ? null : (
        <ScopeValue
          id={fieldId({ field: 'scope_value', roleId: role.id })}
          testId={`invite.value.${role.key}`}
          scope={limit.scope}
          value={limit.scopeValue}
          onChange={(scopeValue) => onChange({ scopeValue })}
          error={errorOf('scope_value')}
          cities={cities}
        />
      )}
      <Field
        id={ends}
        label={t('admin.admins.invite_ends', { role: role.name })}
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
            value={limit.ends}
            onChange={(event) => onChange({ ends: event.target.value })}
            data-testid={`invite.ends.${role.key}`}
          />
        )}
      </Field>
    </div>
  );
}
