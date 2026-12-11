import { Button, Field, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { BackButton } from './back-button';
import { Frame } from './frame';
import { providerName } from './not-linked';
import { outcomeOf } from './outcome';
import { PasswordInput } from './password-input';
import type { PendingLink, Signed, Step } from './steps';

export interface LinkAccountProps {
  link: PendingLink;
  notice?: string | undefined;
  go: (step: Step) => void;
  signed: (signed: Signed) => void;
}

/** The refusals that end a link: the token is spent or expired, so the provider starts again. */
export const linkEnded = (reason: string) => reason === 'unauthenticated';

/**
 * S2 Link Google or Apple to your account, from the mobile board (GAP-MOD03-84). The account's
 * password, or a code by e-mail, proves the account; nothing is linked without it (rule 16). The
 * board's "Unlink … in Settings" sentence is left out: the web has no Settings (GAP-MOD03-86).
 */
export const LinkAccount = ({ link, notice, go, signed }: LinkAccountProps) => {
  const name = providerName(link.provider);
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState(false);
  const [message, setMessage] = useState<string | undefined>(notice);
  const notNow = (why?: string) => go({ kind: 'signIn', notice: why });

  const refused = (error: unknown) => {
    const problem = problemOf(error);
    if (problem.reason === 'locked' && problem.until) {
      go({ kind: 'locked', until: problem.until });
      return;
    }
    if (linkEnded(problem.reason)) {
      notNow(problemMessage(problem));
      return;
    }
    setMessage(problemMessage(problem));
  };

  const confirm = useMutation({
    mutationFn: (typed: string) =>
      call(api.POST('/v1/auth/oauth/link', { body: { link_token: link.token, password: typed } })),
    onSuccess: (answer) => {
      const outcome = outcomeOf(answer, link.provider);
      if ('signed' in outcome) signed(outcome.signed);
      else if ('step' in outcome) go(outcome.step);
      else setMessage(problemMessage({ status: 0, reason: 'bad_response' }));
    },
    onError: (error) => {
      setPassword('');
      refused(error);
    },
  });

  const emailCode = useMutation({
    mutationFn: () =>
      call(api.POST('/v1/auth/oauth/link/start', { body: { link_token: link.token } })),
    onSuccess: (sent) =>
      go({
        kind: 'linkCode',
        link,
        sent: {
          channel: 'email',
          destinationHint: sent.destination_hint,
          resendAt: sent.resend_at,
          expiresAt: sent.expires_at,
        },
      }),
    onError: refused,
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (confirm.isPending) return;
    setMissing(password === '');
    if (password === '') {
      document.getElementById('link-password')?.focus();
      return;
    }
    setMessage(undefined);
    confirm.mutate(password);
  };

  return (
    <Frame
      title={t('auth.link.title', { provider: name })}
      lead={t('auth.link.body', { email: link.emailHint })}
      step="linkAccount"
      back={<BackButton onBack={() => notNow()} />}
      data-testid="linkAccount"
    >
      {message ? (
        <div data-testid="linkAccount.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field
          id="link-password"
          label={t('auth.link.password')}
          required
          error={
            missing ? t('error.field.required', { label: t('auth.link.password') }) : undefined
          }
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="password"
              autoComplete="current-password"
              maxLength={1024}
              toggleTestId="linkAccount.password.toggle"
              data-testid="linkAccount.password"
              value={password}
              readOnly={confirm.isPending}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="ghost"
            size="compact"
            data-testid="linkAccount.forgot"
            onClick={() => go({ kind: 'resetStart' })}
          >
            {t('auth.signIn.forgot')}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            loading={emailCode.isPending}
            data-testid="linkAccount.emailCode"
            onClick={() => emailCode.mutate()}
          >
            {t('auth.link.emailCode')}
          </Button>
        </div>
        <p className="text-body-sm text-fg-2">{t('web.auth.link.note')}</p>
        <Button type="submit" loading={confirm.isPending} data-testid="linkAccount.submit">
          {t('auth.link.submit')}
        </Button>
      </form>
      <Button variant="ghost" data-testid="linkAccount.notNow" onClick={() => notNow()}>
        {t('auth.link.notNow')}
      </Button>
    </Frame>
  );
};
