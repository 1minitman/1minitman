import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { adminRefusal, useAdminWrite } from '../access/admin-actions';
import { rolesQuery, useHolds } from '../access/rbac-queries';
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
import { inviteBody, inviteErrors, type InviteDraft, type InviteField } from '../lib/admin-writes';
import { t } from '../lib/i18n';
import { sortRoles } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A08 `/access/admins/invite` (MOD-01-ADM-06b): full name, display name, work e-mail,
// one or more roles and a reason; a request a second admin approves (rule 7). Each role is granted
// everywhere; a narrower grant is made with "Grant a role" once the admin exists. The staff
// domains are the API's to check (`admin.allowed_email_domains`, rule 45).

export const Route = createFileRoute('/access/admins/invite')({ component: InvitePage });

const FIELD_ID: Record<InviteField, string> = {
  full_name: 'ai-full',
  display_name: 'ai-display',
  email: 'ai-email',
  roles: 'ai-roles',
  reason: 'ai-reason',
};

const EMPTY: InviteDraft = { fullName: '', displayName: '', email: '', roleIds: [], reason: '' };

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
  const [refusal, setRefusal] = useState<string>();
  const errors = inviteErrors(draft);
  const done = sent.length > 0;
  const errorOf = (field: InviteField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const update = (patch: Partial<InviteDraft>) => setDraft((current) => ({ ...current, ...patch }));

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
    if (done || errors.length > 0 || write.isPending) return;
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
    <div className="flex max-w-2xl flex-col gap-4" data-testid="invite.form">
      {tried && errors.length > 0 ? (
        <ErrorSummary
          errors={errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))}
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
        aria-describedby="ai-roles-hint"
        data-testid="invite.roles"
      >
        <legend className="mb-1 text-body-sm font-bold">
          {t('admin.admins.invite_roles')}{' '}
          <span className="font-normal text-fg-2">{t('admin.common.required')}</span>
        </legend>
        <p id="ai-roles-hint" className="text-body-sm text-fg-2">
          {t('admin.admins.invite_roles_hint')}
        </p>
        {listed.map((role) => (
          <label key={role.id} className="inline-flex items-center gap-2 text-body">
            <input
              type="checkbox"
              checked={draft.roleIds.includes(role.id)}
              onChange={(event) =>
                update({
                  roleIds: event.target.checked
                    ? [...draft.roleIds, role.id]
                    : draft.roleIds.filter((id) => id !== role.id),
                })
              }
            />
            {role.name}
          </label>
        ))}
        {errorOf('roles') ? (
          <p className="text-body-sm font-bold text-error" data-testid="invite.roles-error">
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
