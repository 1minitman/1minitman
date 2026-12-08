import type { AdminMe } from '@1minitman/contracts';
import { Button, ConfirmDialog, Dialog, Notice, StatusBadge } from '@1minitman/ui-web';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { AddFactor } from '../auth/add-factor';
import { formatDay, formatDayTime } from '../auth/format';
import { NewPasswordForm } from '../auth/new-password-form';
import { RecoveryCodes } from '../auth/recovery-codes';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import { meQuery, signOut } from '../lib/session';
import { PageHeader } from '../shell/page-header';

// Admin spec A02 `/account/security`: the admin's own sign-in methods, recovery codes and
// password. Slice 1 (MOD-01-ADM-01): the sessions list and the step-up dialog arrive with
// slice 2; until then an action the API refuses with `reauth_required` offers a fresh sign-in.
export const Route = createFileRoute('/account/security')({ component: Security });

// The size of a set of recovery codes (AdminRecoveryCodes).
const CODES_IN_A_SET = 10;

type Factor = AdminMe['factors'][number];
type Open = 'add' | 'password' | 'codes' | undefined;

const Card = ({
  title,
  badge,
  children,
  testId,
}: {
  title: string;
  badge?: ReactNode;
  children: ReactNode;
  testId: string;
}) => (
  <section data-testid={testId} className="flex flex-col gap-3 rounded-sm border p-4 md:p-6">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-title">{title}</h2>
      {badge}
    </div>
    {children}
  </section>
);

function Security() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSuspenseQuery(meQuery);
  const [open, setOpen] = useState<Open>();
  const [removing, setRemoving] = useState<Factor>();
  const [newCodes, setNewCodes] = useState<string[]>();
  const [reauth, setReauth] = useState(false);
  const [done, setDone] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const removeKey = useActionKey();
  const codesKey = useActionKey();

  const refresh = () => queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
  const clear = () => {
    setDone(undefined);
    setFailure(undefined);
    setReauth(false);
  };

  /** True when the refusal was `reauth_required`: every dialog closes and the notice says why. */
  const needsReauth = (problem: ApiProblem) => {
    if (problem.reason !== 'reauth_required') return false;
    setOpen(undefined);
    setRemoving(undefined);
    setReauth(true);
    return true;
  };
  const failed = (error: unknown) => {
    const problem = problemOf(error);
    setOpen(undefined);
    setRemoving(undefined);
    if (needsReauth(problem)) return;
    setFailure(
      problem.reason === 'last_method'
        ? `${t('admin.security.last_method_title')} ${t('admin.security.last_method_body')}`
        : problemMessage(problem),
    );
  };

  const remove = useMutation({
    mutationFn: (factor: Factor) =>
      removeKey.run(factor.id, (header) =>
        call(
          api.DELETE('/admin/v1/me/mfa/{factor_id}', {
            params: { path: { factor_id: factor.id }, header },
          }),
        ),
      ),
    onSuccess: () => {
      setRemoving(undefined);
      setDone(t('admin.security.removed'));
      void refresh();
    },
    onError: failed,
  });

  const makeCodes = useMutation({
    mutationFn: () =>
      codesKey.run(null, (header) =>
        call<{ codes: string[] }>(
          api.POST('/admin/v1/me/recovery-codes/regenerate', { params: { header } }),
        ),
      ),
    onSuccess: (data) => {
      setOpen(undefined);
      setNewCodes(data.codes);
      void refresh();
    },
    onError: failed,
  });

  const leave = useMutation({
    mutationFn: () => signOut(queryClient),
    // Signed out on this side either way; the signed-out page is where it ends.
    onSettled: (_data, _error, back: boolean) =>
      void navigate(
        back
          ? { to: '/sign-in', search: { next: '/account/security' } }
          : { to: '/signed-out', search: { reason: 'signed-out' } },
      ),
  });

  const confirmed = me.factors.filter((factor) => factor.confirmed_at !== null);
  const onlyOne = confirmed.length <= 1;
  const left = me.recovery_codes_left;
  // Without the setting the warning is not guessed at: only an empty set is flagged.
  const low = left <= (me.settings.recovery_codes_low_water ?? 0);

  return (
    <>
      <PageHeader
        title={t('admin.security.title')}
        description={t('admin.security.description')}
        crumbs={[]}
        actions={
          <Button
            data-testid="security.add"
            onClick={() => {
              clear();
              setOpen('add');
            }}
          >
            {t('admin.security.add_method')}
          </Button>
        }
      />
      <div className="flex max-w-3xl flex-col gap-4">
        {reauth ? (
          <Notice
            tone="warning"
            title={t('admin.security.reauth_title')}
            action={
              <Button
                variant="secondary"
                size="compact"
                loading={leave.isPending}
                data-testid="security.reauth"
                onClick={() => leave.mutate(true)}
              >
                {t('admin.security.reauth_action')}
              </Button>
            }
          >
            {t('admin.security.reauth_body')}
          </Notice>
        ) : null}
        {failure ? (
          <Notice tone="error" title={t('admin.security.action_failed')}>
            {failure}
          </Notice>
        ) : null}
        {done ? <Notice tone="success" title={done} /> : null}

        <Card title={t('admin.security.methods')} testId="security.methods">
          <ul className="flex flex-col">
            {confirmed.map((factor) => (
              <li
                key={factor.id}
                data-testid="security.factor"
                className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b py-3 last:border-b-0"
              >
                <div className="min-w-48 flex-1">
                  <p className="flex flex-wrap items-center gap-2 font-bold">
                    {factor.label}
                    <StatusBadge form="outline">
                      {t(
                        factor.kind === 'webauthn'
                          ? 'admin.security.kind_passkey'
                          : 'admin.security.kind_app',
                      )}
                    </StatusBadge>
                  </p>
                  <p className="mt-1 text-body-sm text-fg-2">
                    {factor.confirmed_at === null
                      ? null
                      : factor.last_used_at
                        ? t('admin.security.factor_meta', {
                            added: formatDay(factor.confirmed_at),
                            used: formatDayTime(factor.last_used_at),
                          })
                        : t('admin.security.factor_unused', {
                            added: formatDay(factor.confirmed_at),
                          })}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <Button
                    variant="destructive-outline"
                    size="compact"
                    disabled={onlyOne}
                    aria-label={t('admin.security.remove_named', { label: factor.label })}
                    data-testid="security.factor.remove"
                    onClick={() => {
                      clear();
                      setRemoving(factor);
                    }}
                  >
                    {t('admin.security.remove')}
                  </Button>
                  {onlyOne ? (
                    <span className="text-caption text-fg-2">{t('admin.security.add_first')}</span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {onlyOne ? (
            <Notice tone="info" title={t('admin.security.last_method_title')}>
              {t('admin.security.last_method_body')}
            </Notice>
          ) : null}
          <p className="text-body-sm text-fg-2">{t('admin.security.no_fallback')}</p>
        </Card>

        <Card
          title={t('admin.security.codes_title')}
          testId="security.codes"
          badge={
            <StatusBadge tone={low ? 'warning' : undefined} form="outline">
              {t('admin.security.codes_left', { count: left, total: CODES_IN_A_SET })}
            </StatusBadge>
          }
        >
          <p className="text-body-sm text-fg-2">{t('admin.security.codes_help')}</p>
          {low ? (
            <Notice
              tone="warning"
              title={
                left === 0
                  ? t('admin.security.codes_none')
                  : t('admin.security.codes_low', { count: left })
              }
            />
          ) : null}
          <div>
            <Button
              variant="secondary"
              data-testid="security.codes.make"
              onClick={() => {
                clear();
                setOpen('codes');
              }}
            >
              {t('admin.security.make_codes')}
            </Button>
          </div>
        </Card>

        <Card title={t('admin.security.password_title')} testId="security.password">
          <p className="text-body-sm text-fg-2">
            {me.settings.password_min_length === null
              ? t('admin.security.password_help_plain')
              : t('admin.security.password_help', { min: me.settings.password_min_length })}
          </p>
          <div>
            <Button
              variant="secondary"
              data-testid="security.password.change"
              onClick={() => {
                clear();
                setOpen('password');
              }}
            >
              {t('admin.security.change_password')}
            </Button>
          </div>
        </Card>

        {/* Until the user menu arrives (MOD-01-ADM-03), sign-out lives here. */}
        <Card title={t('admin.security.session_title')} testId="security.session">
          <p className="text-body-sm text-fg-2">
            {t('admin.security.session_body', { email: me.admin.email })}
          </p>
          <div>
            <Button
              variant="secondary"
              loading={leave.isPending}
              data-testid="security.sign-out"
              onClick={() => leave.mutate(false)}
            >
              {t('admin.security.sign_out')}
            </Button>
          </div>
        </Card>
      </div>

      <Dialog
        open={open === 'add'}
        onOpenChange={(next) => setOpen(next ? 'add' : undefined)}
        title={t('admin.security.add_method')}
        description={t('admin.security.add_method_body')}
        closeLabel={t('admin.common.close')}
        data-testid="security.add.dialog"
      >
        <AddFactor
          passkeysEnabled={me.passkeys_enabled}
          onProblem={needsReauth}
          onAdded={() => {
            setOpen(undefined);
            setDone(t('admin.security.added'));
            void refresh();
          }}
        />
      </Dialog>

      <Dialog
        open={open === 'password'}
        onOpenChange={(next) => setOpen(next ? 'password' : undefined)}
        title={t('admin.security.change_password')}
        closeLabel={t('admin.common.close')}
        data-testid="security.password.dialog"
      >
        <NewPasswordForm
          email={me.admin.email}
          minLength={me.settings.password_min_length}
          submitLabel={t('admin.security.save_password')}
          onProblem={needsReauth}
          secondary={
            <Button variant="secondary" onClick={() => setOpen(undefined)}>
              {t('admin.common.cancel')}
            </Button>
          }
          onDone={() => {
            setOpen(undefined);
            setDone(t('admin.security.password_changed'));
          }}
        />
      </Dialog>

      <ConfirmDialog
        open={open === 'codes'}
        onOpenChange={(next) => setOpen(next ? 'codes' : undefined)}
        title={t('admin.security.make_codes_title')}
        description={t('admin.security.make_codes_body')}
        labels={{ confirm: t('admin.security.make_codes'), cancel: t('admin.common.cancel') }}
        busy={makeCodes.isPending}
        onConfirm={() => makeCodes.mutate()}
      />

      <ConfirmDialog
        open={removing !== undefined}
        onOpenChange={(next) => (next ? undefined : setRemoving(undefined))}
        title={t('admin.security.remove_title', { label: removing?.label ?? '' })}
        description={t('admin.security.remove_body')}
        destructive
        labels={{
          confirm: t('admin.security.remove_named', { label: removing?.label ?? '' }),
          cancel: t('admin.common.cancel'),
        }}
        busy={remove.isPending}
        onConfirm={() => (removing ? remove.mutate(removing) : undefined)}
      />

      <Dialog
        open={newCodes !== undefined}
        onOpenChange={(next) => (next ? undefined : setNewCodes(undefined))}
        title={t('admin.security.new_codes_title')}
        description={t('admin.security.new_codes_body')}
        dismissOnOutsideClick={false}
        data-testid="security.codes.dialog"
        footer={
          <Button onClick={() => setNewCodes(undefined)} data-testid="security.codes.done">
            {t('admin.security.done')}
          </Button>
        }
      >
        <RecoveryCodes codes={newCodes ?? []} />
      </Dialog>
    </>
  );
}
