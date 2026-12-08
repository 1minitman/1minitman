import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { AuthFrame } from '../auth/auth-frame';
import { formatClock } from '../auth/format';
import { PasswordInput } from '../auth/password-input';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';
import { setPendingSignIn } from '../lib/session';
import { safeReturnPath } from '../lib/session-redirect';
import { useOnline } from '../shell/use-online';
import type { AdminSignInChallenge } from '@1minitman/contracts';

interface SignInSearch {
  next?: string;
  /** Set when the second step ran out of time. */
  expired?: true;
}

// Admin spec A02 `/sign-in`: e-mail and password, then the second step.
export const Route = createFileRoute('/sign-in/')({
  validateSearch: (search: Record<string, unknown>): SignInSearch => ({
    ...(typeof search.next === 'string' ? { next: search.next } : {}),
    ...(search.expired === true || search.expired === 'true' ? { expired: true } : {}),
  }),
  component: SignIn,
});

interface Message {
  tone: 'error' | 'warning' | 'info';
  title: string;
  body?: string;
}

/** The words for each refusal of the password step (admin spec A02 states). */
const messageFor = (problem: ApiProblem): Message => {
  switch (problem.reason) {
    case 'invalid_credentials':
    case 'validation':
      return {
        tone: 'error',
        title: t('admin.auth.wrong_title'),
        body:
          problem.triesLeft === undefined
            ? t('admin.auth.wrong_body')
            : t('admin.auth.tries_left', { count: problem.triesLeft }),
      };
    case 'locked':
      return {
        tone: 'error',
        title: problem.until
          ? t('admin.auth.locked_title', { time: formatClock(problem.until) })
          : t('error.locked'),
        body: t('admin.auth.locked_body'),
      };
    case 'mfa_enrolment_required':
      return problem.cause === 'invited'
        ? {
            tone: 'info',
            title: t('admin.auth.invited_title'),
            body: t('admin.auth.invited_body'),
          }
        : {
            tone: 'warning',
            title: t('admin.auth.mfa_missing_title'),
            body: t('admin.auth.mfa_missing_body'),
          };
    case 'suspended':
      return {
        tone: 'error',
        title: t('admin.auth.access_off_title'),
        body: t('admin.auth.access_off_body'),
      };
    case 'ip_not_allowed':
      return {
        tone: 'error',
        title: t('admin.auth.network_title'),
        body: t('admin.auth.network_body'),
      };
    case 'no_connection':
      return {
        tone: 'warning',
        title: t('admin.auth.offline_title'),
        body: t('admin.auth.offline_body'),
      };
    default:
      return { tone: 'error', title: t('admin.auth.problem_title'), body: problemMessage(problem) };
  }
};

function SignIn() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const online = useOnline();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState<{ email?: true; password?: true }>({});
  const [message, setMessage] = useState<Message | undefined>(
    search.expired
      ? {
          tone: 'warning',
          title: t('admin.auth.step_expired_title'),
          body: t('admin.auth.step_expired_body'),
        }
      : undefined,
  );
  const [lockedUntil, setLockedUntil] = useState<string>();

  // The pause ends by itself: the fields come back at the time the API gave.
  useEffect(() => {
    if (!lockedUntil) return;
    const wait = Math.max(0, new Date(lockedUntil).getTime() - Date.now());
    const timer = window.setTimeout(() => setLockedUntil(undefined), wait);
    return () => window.clearTimeout(timer);
  }, [lockedUntil]);

  const signIn = useMutation({
    mutationFn: (body: { email: string; password: string }) =>
      call<AdminSignInChallenge>(api.POST('/admin/v1/auth/password', { body })),
    onSuccess: (challenge, body) => {
      setPendingSignIn({ email: body.email, challenge, next: safeReturnPath(search.next) });
      void navigate({ to: '/sign-in/mfa' });
    },
    onError: (error) => {
      const problem = problemOf(error);
      setMessage(messageFor(problem));
      setPassword('');
      if (problem.reason === 'locked' && problem.until) setLockedUntil(problem.until);
    },
  });

  const paused = lockedUntil !== undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (signIn.isPending || paused || !online) return;
    const address = email.trim();
    const gaps = {
      ...(address === '' ? { email: true as const } : {}),
      ...(password === '' ? { password: true as const } : {}),
    };
    setMissing(gaps);
    if (gaps.email || gaps.password) {
      document.getElementById(gaps.email ? 'sign-in-email' : 'sign-in-password')?.focus();
      return;
    }
    setMessage(undefined);
    signIn.mutate({ email: address, password });
  };

  const shown: Message | undefined = online
    ? message
    : {
        tone: 'warning',
        title: t('admin.auth.offline_title'),
        body: t('admin.auth.offline_body'),
      };

  return (
    <AuthFrame title={t('admin.auth.sign_in_title')} data-testid="sign-in">
      {shown ? (
        <Notice tone={shown.tone} title={shown.title}>
          {shown.body}
        </Notice>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field
          id="sign-in-email"
          label={t('admin.auth.email')}
          required
          error={
            missing.email ? t('error.field.required', { label: t('admin.auth.email') }) : undefined
          }
        >
          {(control) => (
            <TextInput
              {...control}
              type="email"
              name="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={254}
              data-testid="sign-in.email"
              value={email}
              readOnly={signIn.isPending || paused}
              onChange={(event) => setEmail(event.target.value)}
            />
          )}
        </Field>
        <Field
          id="sign-in-password"
          label={t('admin.auth.password')}
          required
          error={
            missing.password
              ? t('error.field.required', { label: t('admin.auth.password') })
              : undefined
          }
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="password"
              autoComplete="current-password"
              maxLength={1024}
              data-testid="sign-in.password"
              value={password}
              readOnly={signIn.isPending || paused}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        <Button
          type="submit"
          loading={signIn.isPending}
          disabled={paused || !online}
          data-testid="sign-in.submit"
        >
          {t('admin.auth.continue')}
        </Button>
        <p role="status" className="text-body-sm text-fg-2 empty:hidden">
          {signIn.isPending
            ? t('admin.auth.checking')
            : paused
              ? t('admin.auth.fields_paused', { time: formatClock(lockedUntil) })
              : ''}
        </p>
      </form>
      <p className="text-body-sm text-fg-2">{t('admin.auth.lost_help')}</p>
    </AuthFrame>
  );
}
