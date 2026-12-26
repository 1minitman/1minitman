import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { BackButton } from './back-button';
import { Frame } from './frame';
import type { Step } from './steps';
import { useOnline } from './use-online';

export interface ResetStartProps {
  email?: string | undefined;
  notice?: string | undefined;
  go: (step: Step) => void;
}

/**
 * R1 Reset your password, from the mobile board (GAP-MOD03-84). The answer is the same for every
 * address (rule 4), so the next step always follows. R1's Google and Apple note waits for
 * `MOD-03-WEB-01c`, which brings those buttons (GAP-MOD03-85).
 */
export const ResetStart = ({ email: initial = '', notice, go }: ResetStartProps) => {
  const online = useOnline();
  const [email, setEmail] = useState(initial);
  const [missing, setMissing] = useState(false);
  const [message, setMessage] = useState<string | undefined>(notice);

  const start = useMutation({
    mutationFn: (address: string) =>
      call(api.POST('/v1/auth/password/reset/start', { body: { email: address } })),
    onSuccess: (sent, address) =>
      go({
        kind: 'resetCode',
        email: address,
        sent: { resendAt: sent.resend_at, expiresAt: sent.expires_at },
      }),
    onError: (error) => {
      const problem = problemOf(error);
      if (problem.reason === 'locked' && problem.until) {
        go({ kind: 'locked', until: problem.until });
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (start.isPending) return;
    const address = email.trim();
    setMissing(address === '');
    if (address === '') {
      document.getElementById('reset-email')?.focus();
      return;
    }
    if (!online) {
      setMessage(problemMessage({ status: 0, reason: 'no_connection' }));
      return;
    }
    setMessage(undefined);
    start.mutate(address);
  };

  const backToSignIn = () => go({ kind: 'signIn' });
  const shown = online ? message : problemMessage({ status: 0, reason: 'no_connection' });

  return (
    <Frame
      title={t('auth.reset.title')}
      lead={t('auth.reset.body')}
      step="resetStart"
      back={<BackButton onBack={backToSignIn} />}
      data-testid="resetStart"
    >
      {shown ? (
        <div data-testid="resetStart.message">
          <Notice tone={online ? 'error' : 'warning'} live title={shown} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field
          id="reset-email"
          label={t('auth.signIn.email')}
          required
          error={missing ? t('error.field.required', { label: t('auth.signIn.email') }) : undefined}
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
              data-testid="resetStart.email"
              value={email}
              readOnly={start.isPending}
              onChange={(event) => setEmail(event.target.value)}
            />
          )}
        </Field>
        <Button type="submit" loading={start.isPending} data-testid="resetStart.send">
          {t('auth.confirmDevice.send')}
        </Button>
      </form>
      <Button variant="ghost" size="compact" data-testid="resetStart.back" onClick={backToSignIn}>
        {t('auth.reset.backToSignIn')}
      </Button>
    </Frame>
  );
};
