import { Button, Field, Notice, Select, TextInput, useInvalidSubmit } from '@1minitman/ui-web';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute, redirect, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { AuthFrame, linkClass } from '../auth/auth-frame';
import { formatClock } from '../auth/format';
import { rateLimitEnd, usePause } from '../auth/use-pause';
import { PasskeyError, askForPasskey, passkeysSupported } from '../auth/webauthn';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { forgetSession, pendingSignIn, setPendingSignIn } from '../lib/session';

// Admin spec A02 `/sign-in/mfa`: passkey, authenticator code or recovery code. The step lives
// in memory only, so opening this address directly (or reloading it) starts sign-in again.
export const Route = createFileRoute('/sign-in/mfa')({
  beforeLoad: () => {
    if (!pendingSignIn()) throw redirect({ to: '/sign-in' });
  },
  component: SecondStep,
});

type Mode = 'passkey' | 'app' | 'recovery' | 'none';
interface Message {
  title: string;
  body?: string;
}

function SecondStep() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Read once: the pending sign-in is cleared on success, while this page is still mounted.
  const [pending] = useState(pendingSignIn);
  const factors = pending?.challenge.factors ?? [];
  const apps = factors.filter((factor) => factor.kind === 'totp');
  const hasPasskey =
    (pending?.challenge.passkeys_enabled ?? false) &&
    factors.some((factor) => factor.kind === 'webauthn');
  const hasApp = apps.length > 0;
  const hasRecovery = pending?.challenge.recovery_codes_enabled ?? false;

  // The API lists the factor used most recently first: that kind is offered first.
  // Only a method that can work here is offered; none at all is said plainly.
  const [mode, setMode] = useState<Mode>(() => {
    if (factors[0]?.kind === 'webauthn' && hasPasskey) return 'passkey';
    if (hasApp) return 'app';
    if (hasPasskey) return 'passkey';
    return hasRecovery ? 'recovery' : 'none';
  });
  const [factorId, setFactorId] = useState(apps[0]?.id ?? '');
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState('');
  const [fieldError, setFieldError] = useState<string>();
  // P-1080 (TRX-856): a refused send moves focus to the first invalid field.
  const { focusInvalid } = useInvalidSubmit();
  const [message, setMessage] = useState<Message>();
  const [lockedUntil, setLockedUntil] = usePause();

  const done = () => {
    const next = pending?.next;
    forgetSession(queryClient);
    // The guard reads the new session and sends an unfinished one to its setup step.
    void navigate({ to: next ?? '/' });
  };

  const refused = (error: unknown, wrong: Message) => {
    const problem = problemOf(error);
    if (problem.reason === 'unauthenticated') {
      setPendingSignIn(undefined);
      void navigate({ to: '/sign-in', search: { expired: true } });
    } else if (problem.reason === 'code_wrong' || problem.reason === 'validation') {
      setMessage(wrong);
    } else if (problem.reason === 'locked') {
      setLockedUntil(problem.until ?? new Date().toISOString());
      setMessage({
        title: problem.until
          ? t('admin.auth.locked_title', { time: formatClock(problem.until) })
          : t('error.locked'),
        body: t('admin.auth.locked_body'),
      });
    } else if (problem.reason === 'rate_limited') {
      // P-1021 (C6): too many tries pauses the form, as a lock does, for as long as the API says.
      setLockedUntil(rateLimitEnd(problem));
      setMessage({ title: t('admin.auth.problem_title'), body: problemMessage(problem) });
    } else if (problem.reason === 'ip_not_allowed') {
      setMessage({ title: t('admin.auth.network_title'), body: t('admin.auth.network_body') });
    } else {
      setMessage({ title: t('admin.auth.problem_title'), body: problemMessage(problem) });
    }
  };

  const passkey = useMutation({
    mutationFn: async () => {
      if (!passkeysSupported()) throw new PasskeyError('unsupported');
      const options = await call(api.POST('/admin/v1/auth/mfa/webauthn/options'));
      const assertion = await askForPasskey(options);
      return call(api.POST('/admin/v1/auth/mfa/webauthn/verify', { body: assertion as never }));
    },
    onSuccess: done,
    onError: (error) => {
      if (error instanceof PasskeyError) {
        setMessage(
          error.failure === 'unsupported'
            ? {
                title: t('admin.auth.passkey_unsupported_title'),
                body: hasApp ? t('admin.auth.passkey_unsupported_body') : undefined,
              }
            : {
                title: t('admin.auth.passkey_cancelled_title'),
                body: t(
                  hasApp
                    ? 'admin.auth.passkey_cancelled_body'
                    : 'admin.auth.passkey_cancelled_only_body',
                ),
              },
        );
        return;
      }
      refused(error, {
        title: t('admin.auth.passkey_refused_title'),
        body: t('admin.auth.passkey_refused_body'),
      });
    },
  });

  const totp = useMutation({
    mutationFn: (body: { factor_id: string; code: string }) =>
      call(api.POST('/admin/v1/auth/mfa/totp', { body })),
    onSuccess: done,
    onError: (error) => {
      setCode('');
      refused(error, {
        title: t('admin.auth.code_wrong_title'),
        body: t('admin.auth.code_wrong_body'),
      });
    },
  });

  const recover = useMutation({
    mutationFn: (body: { code: string }) =>
      call(api.POST('/admin/v1/auth/recovery-code', { body })),
    onSuccess: done,
    onError: (error) =>
      refused(error, {
        title: t('admin.auth.code_wrong_title'),
        body: t('admin.auth.recovery_wrong_body'),
      }),
  });

  const busy = passkey.isPending || totp.isPending || recover.isPending;
  const paused = lockedUntil !== undefined;

  const change = (to: Mode) => {
    setMode(to);
    setMessage(paused ? message : undefined);
    setFieldError(undefined);
  };

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    if (busy || paused) return;
    const digits = code.replace(/\s/g, '');
    if (!/^\d{6}$/.test(digits)) {
      setFieldError(t('error.field.invalid_format', { label: t('admin.enrol.code6') }));
      focusInvalid();
      return;
    }
    setFieldError(undefined);
    setMessage(undefined);
    totp.mutate({ factor_id: factorId, code: digits });
  };

  const submitRecovery = (event: FormEvent) => {
    event.preventDefault();
    if (busy || paused) return;
    const value = recovery.trim();
    if (value === '') {
      setFieldError(t('error.field.required', { label: t('admin.auth.recovery_label') }));
      focusInvalid();
      return;
    }
    setFieldError(undefined);
    setMessage(undefined);
    recover.mutate({ code: value });
  };

  return (
    <AuthFrame
      title={t('admin.auth.mfa_title')}
      step={mode}
      data-testid="sign-in.mfa"
      lead={
        <>
          {t('admin.auth.signed_in_as')} <strong className="text-fg">{pending?.email}</strong> ·{' '}
          <Link
            to="/sign-in"
            className={linkClass}
            onClick={() => setPendingSignIn(undefined)}
            data-testid="mfa.not-you"
          >
            {t('admin.auth.not_you')}
          </Link>
        </>
      }
    >
      {message ? (
        <Notice tone="error" title={message.title}>
          {message.body}
        </Notice>
      ) : null}

      {mode === 'none' ? (
        <Notice tone="warning" title={t('admin.auth.mfa_missing_title')}>
          {t('admin.auth.mfa_missing_body')}
        </Notice>
      ) : null}

      {mode === 'passkey' ? (
        <div className="flex flex-col gap-3">
          <Button
            loading={passkey.isPending}
            disabled={paused}
            data-testid="mfa.passkey"
            onClick={() => {
              if (busy || paused) return;
              setMessage(undefined);
              passkey.mutate();
            }}
          >
            {t('admin.auth.use_passkey')}
          </Button>
          <p className="text-body-sm text-fg-2">{t('admin.auth.passkey_help')}</p>
          {hasApp ? (
            <>
              <p aria-hidden className="text-center text-caption text-fg-2">
                {t('admin.auth.or')}
              </p>
              <Button variant="secondary" data-testid="mfa.use-app" onClick={() => change('app')}>
                {t('admin.auth.use_app')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {mode === 'app' ? (
        <form noValidate onSubmit={submitCode} className="flex flex-col gap-4">
          {apps.length > 1 ? (
            <Field label={t('admin.enrol.app')}>
              {(control) => (
                <Select
                  {...control}
                  data-testid="mfa.app"
                  value={factorId}
                  onChange={(event) => setFactorId(event.target.value)}
                >
                  {apps.map((factor) => (
                    <option key={factor.id} value={factor.id}>
                      {factor.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : null}
          <Field
            label={t('admin.auth.code_label')}
            required
            hint={t('admin.auth.code_help')}
            error={fieldError}
          >
            {(control) => (
              <TextInput
                {...control}
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                data-testid="mfa.code"
                value={code}
                readOnly={totp.isPending || paused}
                onChange={(event) => {
                  setCode(event.target.value);
                  setFieldError(undefined);
                }}
              />
            )}
          </Field>
          <Button
            type="submit"
            loading={totp.isPending}
            disabled={paused}
            data-testid="mfa.confirm"
          >
            {t('admin.auth.confirm')}
          </Button>
          {hasPasskey ? (
            <button
              type="button"
              className={`${linkClass} self-start`}
              data-testid="mfa.use-passkey"
              onClick={() => change('passkey')}
            >
              {t('admin.auth.use_passkey_instead')}
            </button>
          ) : null}
        </form>
      ) : null}

      {mode === 'recovery' ? (
        <form noValidate onSubmit={submitRecovery} className="flex flex-col gap-4">
          <Field
            label={t('admin.auth.recovery_label')}
            required
            hint={t('admin.auth.recovery_help')}
            error={fieldError}
          >
            {(control) => (
              <TextInput
                {...control}
                name="recovery-code"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={32}
                className="font-code"
                data-testid="mfa.recovery.code"
                value={recovery}
                readOnly={recover.isPending || paused}
                onChange={(event) => {
                  setRecovery(event.target.value);
                  setFieldError(undefined);
                }}
              />
            )}
          </Field>
          <Button
            type="submit"
            loading={recover.isPending}
            disabled={paused}
            data-testid="mfa.recovery.submit"
          >
            {t('admin.auth.recovery_submit')}
          </Button>
          {hasPasskey || hasApp ? (
            <button
              type="button"
              className={`${linkClass} self-start`}
              data-testid="mfa.recovery.back"
              onClick={() => change(hasPasskey ? 'passkey' : 'app')}
            >
              {t(hasPasskey ? 'admin.auth.back_to_passkey' : 'admin.auth.back_to_app')}
            </button>
          ) : null}
        </form>
      ) : null}

      {hasRecovery && mode !== 'recovery' ? (
        <button
          type="button"
          className={`${linkClass} self-start`}
          data-testid="mfa.use-recovery"
          onClick={() => change('recovery')}
        >
          {t('admin.auth.use_recovery')}
        </button>
      ) : null}
    </AuthFrame>
  );
}
