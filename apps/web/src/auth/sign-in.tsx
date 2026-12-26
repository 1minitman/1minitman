import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, deviceId } from '../lib/api';
import { env } from '../lib/env';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import type { ProviderToken } from './provider-buttons';
import { signInMessage } from '../lib/sign-in';
import { useConfig } from '../maintenance/store';
import { outcomeOf } from './outcome';
import { ProviderButtons } from './provider-buttons';
import { Frame } from './frame';
import { PasswordInput } from './password-input';
import type { Signed, Step } from './steps';
import { useOnline } from './use-online';

export interface SignInProps {
  /** Why the member is here, if not by choice: a session that ended. */
  notice?: string | undefined;
  go: (step: Step) => void;
  signed: (signed: Signed) => void;
}

/**
 * L1 Sign in and L1·E Wrong password, from the mobile boards (GAP-MOD03-82). The web shows e-mail
 * and password, and Google and Apple when the config gives their client ids (MOD-03-WEB-01c,
 * TRX-171); no phone sign-in (Q3). "Forgot password?" and L1·E's "Reset password" open the reset
 * (MOD-03-WEB-01b). L1·E's "Use that instead" is left out: the provider row is on the same page.
 */
export const SignIn = ({ notice, go, signed }: SignInProps) => {
  const online = useOnline();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState<{ email?: true; password?: true }>({});
  const [message, setMessage] = useState<string | undefined>(notice);
  const [wrongPassword, setWrongPassword] = useState(false);
  const reset = () => go({ kind: 'resetStart', email: email.trim() || undefined });
  const { oauth } = useConfig();

  const provider = useMutation({
    mutationFn: (token: ProviderToken) =>
      call(
        api.POST(token.provider === 'google' ? '/v1/auth/oauth/google' : '/v1/auth/oauth/apple', {
          body: {
            id_token: token.idToken,
            nonce: token.nonce,
            intent: 'sign_in',
            device_id: deviceId(),
            integrity_token: null,
            locale: 'en',
            ...(token.name ? { name: token.name } : {}),
          },
        }),
      ),
    onSuccess: (answer, token) => {
      const outcome = outcomeOf(answer, token.provider);
      if ('signed' in outcome) signed(outcome.signed);
      else if ('step' in outcome) go(outcome.step);
      else setMessage(problemMessage({ status: 0, reason: 'bad_response' }));
    },
    onError: (error) => {
      const problem = problemOf(error);
      if (problem.reason === 'locked' && problem.until) {
        go({ kind: 'locked', until: problem.until });
        return;
      }
      setWrongPassword(false);
      setMessage(problemMessage(problem));
    },
  });

  const signIn = useMutation({
    mutationFn: (body: { email: string; password: string }) =>
      call(
        api.POST('/v1/auth/password/login', {
          body: { email: body.email, password: body.password, device_id: deviceId() },
        }),
      ),
    onSuccess: (answer) => {
      if (answer.status === 'signed_in') {
        signed({ accessToken: answer.access_token, accountStatus: answer.account_status });
        return;
      }
      go({
        kind: 'confirmDevice',
        pending: {
          token: answer.pending_token,
          channels: answer.channels,
        },
      });
    },
    onError: (error) => {
      const problem = problemOf(error);
      setPassword('');
      if (problem.reason === 'locked' && problem.until) {
        go({ kind: 'locked', until: problem.until });
        return;
      }
      setWrongPassword(problem.reason === 'invalid_credentials');
      setMessage(signInMessage(problem));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (signIn.isPending) return;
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
    if (!online) {
      setMessage(problemMessage({ status: 0, reason: 'no_connection' }));
      return;
    }
    setMessage(undefined);
    setWrongPassword(false);
    signIn.mutate({ email: address, password });
  };

  const shown = online ? message : problemMessage({ status: 0, reason: 'no_connection' });

  return (
    <Frame
      title={t('auth.signIn.title')}
      lead={t('auth.signIn.subtitle')}
      step="signIn"
      data-testid="signIn"
    >
      {shown ? (
        <div data-testid="signIn.message">
          <Notice tone={online ? 'error' : 'warning'} live title={shown}>
            {online && wrongPassword ? (
              <Button
                variant="secondary"
                size="compact"
                data-testid="signIn.resetPassword"
                onClick={reset}
              >
                {t('auth.signIn.resetPassword')}
              </Button>
            ) : null}
          </Notice>
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field
          id="sign-in-email"
          label={t('auth.signIn.email')}
          required
          error={
            missing.email ? t('error.field.required', { label: t('auth.signIn.email') }) : undefined
          }
        >
          {(control) => (
            <TextInput
              {...control}
              type="email"
              name="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={254}
              data-testid="signIn.email"
              value={email}
              readOnly={signIn.isPending}
              onChange={(event) => setEmail(event.target.value)}
            />
          )}
        </Field>
        <Field
          id="sign-in-password"
          label={t('auth.signIn.password')}
          required
          error={
            missing.password
              ? t('error.field.required', { label: t('auth.signIn.password') })
              : undefined
          }
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="password"
              autoComplete="current-password"
              maxLength={1024}
              data-testid="signIn.password"
              value={password}
              readOnly={signIn.isPending}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        <Button
          variant="ghost"
          size="compact"
          className="self-start"
          data-testid="signIn.forgot"
          onClick={reset}
        >
          {t('auth.signIn.forgot')}
        </Button>
        <Button type="submit" loading={signIn.isPending} data-testid="signIn.submit">
          {t('auth.signIn.submit')}
        </Button>
      </form>
      <ProviderButtons
        ids={oauth}
        busy={provider.isPending}
        onToken={(token) => {
          setMessage(undefined);
          provider.mutate(token);
        }}
        onUnavailable={() => setMessage(problemMessage({ status: 502, reason: 'provider_error' }))}
      />
      {env.siteUrl ? (
        <p className="text-body-sm">
          {t('auth.signIn.newMember')}{' '}
          <a
            href={new URL('/download', env.siteUrl).toString()}
            className="font-bold underline underline-offset-2"
            data-testid="signIn.createAccount"
          >
            {t('auth.signIn.createAccount')}
          </a>
        </p>
      ) : null}
    </Frame>
  );
};
