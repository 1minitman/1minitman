import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { AddFactor } from '../auth/add-factor';
import { AuthFrame } from '../auth/auth-frame';
import { Stepper } from '../auth/stepper';
import { api } from '../lib/api';
import { requireSession } from '../lib/guard';
import { useActionKey } from '../lib/idempotency';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { meQuery, setFreshRecoveryCodes } from '../lib/session';
import { PASSWORD_CHANGE_PATH } from '../lib/session-redirect';

// Admin spec A02: a second factor is required before the console opens (rules 15 and 16),
// for an invited admin and after a recovery-code sign-in. It cannot be skipped.
export const Route = createFileRoute('/enrol/mfa')({
  beforeLoad: async ({ context }) => {
    const me = await requireSession(context.queryClient);
    if (!me.enrolment.password_set) throw redirect({ to: PASSWORD_CHANGE_PATH });
    if (!me.enrolment.must_add_factor) throw redirect({ to: '/overview' });
  },
  component: AddSecondFactor,
});

function AddSecondFactor() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSuspenseQuery(meQuery);
  const [step, setStep] = useState<'choose' | 'app'>('choose');
  const [added, setAdded] = useState(false);
  const codesKey = useActionKey();

  // A confirmed factor counts as a fresh check, so the first set of codes needs no step-up.
  const codes = useMutation({
    mutationFn: () =>
      codesKey.run(null, (header) =>
        call<{ codes: string[] }>(
          api.POST('/admin/v1/me/recovery-codes/regenerate', { params: { header } }),
        ),
      ),
    onSuccess: (data) => {
      setFreshRecoveryCodes(data.codes);
      void queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
      void navigate({ to: '/enrol/recovery-codes' });
    },
  });

  const title = added
    ? t('admin.enrol.codes_title')
    : step === 'app'
      ? t('admin.enrol.app_title')
      : t('admin.enrol.factor_title');

  return (
    <AuthFrame
      title={title}
      step={added ? 'codes' : step}
      lead={
        added
          ? undefined
          : step === 'app'
            ? t('admin.enrol.app_body')
            : t(
                me.session.kind === 'recovery'
                  ? 'admin.enrol.recovery_factor_body'
                  : 'admin.enrol.factor_body',
              )
      }
      before={<Stepper current={added ? 'codes' : 'factor'} />}
      data-testid="enrol.mfa"
    >
      {added ? (
        codes.isError ? (
          <>
            <Notice tone="error" title={t('admin.enrol.codes_failed_title')}>
              {problemMessage(problemOf(codes.error))}
            </Notice>
            <Button onClick={() => codes.mutate()} data-testid="enrol.codes.retry">
              {t('admin.common.retry')}
            </Button>
          </>
        ) : (
          <p role="status" className="flex items-center gap-2 text-body-sm">
            <Spinner />
            {t('admin.enrol.making_codes')}
          </p>
        )
      ) : (
        <>
          <AddFactor
            passkeysEnabled={me.passkeys_enabled}
            onStep={setStep}
            onAdded={() => {
              setAdded(true);
              codes.mutate();
            }}
          />
          {step === 'choose' ? (
            <p className="text-body-sm text-fg-2">{t('admin.enrol.no_fallback')}</p>
          ) : null}
        </>
      )}
    </AuthFrame>
  );
}
