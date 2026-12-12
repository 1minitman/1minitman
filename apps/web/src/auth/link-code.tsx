import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { cleanCode, clock, codeSentText, isCompleteCode } from '../lib/sign-in';
import { BackButton } from './back-button';
import { Frame } from './frame';
import { linkEnded } from './link-account';
import { outcomeOf } from './outcome';
import type { PendingLink, SentCode, Signed, Step } from './steps';
import { useNow } from './use-now';

export interface LinkCodeProps {
  link: PendingLink;
  sent: SentCode;
  go: (step: Step) => void;
  signed: (signed: Signed) => void;
}

/** S2's "Email me a code instead": L3's flow and words, the code proving the account. */
export const LinkCode = ({ link, sent, go, signed }: LinkCodeProps) => {
  const [code, setCode] = useState('');
  const [current, setCurrent] = useState(sent);
  const [fieldError, setFieldError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const now = useNow(true);
  const resendIn = new Date(current.resendAt).getTime() - now;
  const back = (notice?: string) => go({ kind: 'linkAccount', link, notice });

  const ended = (error: unknown) => {
    const problem = problemOf(error);
    if (problem.reason === 'locked' && problem.until) {
      go({ kind: 'locked', until: problem.until });
      return true;
    }
    if (linkEnded(problem.reason)) {
      go({ kind: 'signIn', notice: problemMessage(problem) });
      return true;
    }
    return false;
  };

  const verify = useMutation({
    mutationFn: (typed: string) =>
      call(api.POST('/v1/auth/oauth/link', { body: { link_token: link.token, code: typed } })),
    onSuccess: (answer) => {
      const outcome = outcomeOf(answer, link.provider);
      if ('signed' in outcome) signed(outcome.signed);
      else if ('step' in outcome) go(outcome.step);
      else setMessage(problemMessage({ status: 0, reason: 'bad_response' }));
    },
    onError: (error) => {
      if (ended(error)) return;
      const problem = problemOf(error);
      setCode('');
      if (problem.reason === 'code_expired') {
        back(problemMessage(problem));
        return;
      }
      if (problem.reason === 'code_wrong') {
        setFieldError(problemMessage(problem));
        document.getElementById('link-code')?.focus();
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const resend = useMutation({
    mutationFn: () =>
      call(api.POST('/v1/auth/oauth/link/start', { body: { link_token: link.token } })),
    onSuccess: (again) => {
      setCurrent({
        channel: 'email',
        destinationHint: again.destination_hint,
        resendAt: again.resend_at,
        expiresAt: again.expires_at,
      });
      setFieldError(undefined);
      setMessage(undefined);
    },
    onError: (error) => {
      if (!ended(error)) setMessage(problemMessage(problemOf(error)));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (verify.isPending) return;
    setMessage(undefined);
    if (!isCompleteCode(code)) {
      setFieldError(t('auth.enterCode.incomplete'));
      document.getElementById('link-code')?.focus();
      return;
    }
    setFieldError(undefined);
    verify.mutate(code);
  };

  return (
    <Frame
      title={t('auth.enterCode.title')}
      lead={codeSentText('email', current.destinationHint, current.expiresAt, now)}
      step="linkCode"
      back={<BackButton onBack={() => back()} />}
      data-testid="linkCode"
    >
      {message ? (
        <div data-testid="linkCode.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field id="link-code" label={t('auth.enterCode.label')} required error={fieldError}>
          {(control) => (
            <TextInput
              {...control}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              className="tracking-[0.4em] tabular-nums"
              data-testid="linkCode.code"
              value={code}
              readOnly={verify.isPending}
              onChange={(event) => setCode(cleanCode(event.target.value))}
            />
          )}
        </Field>
        <Button type="submit" loading={verify.isPending} data-testid="linkCode.verify">
          {t('auth.enterCode.verify')}
        </Button>
      </form>
      {resendIn > 0 ? (
        <p className="text-body-sm text-fg-2" data-testid="linkCode.resendIn">
          {t('auth.enterCode.resendIn', { time: clock(resendIn) })}
        </p>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          loading={resend.isPending}
          data-testid="linkCode.resend"
          onClick={() => resend.mutate()}
        >
          {t('auth.enterCode.resend')}
        </Button>
      )}
    </Frame>
  );
};
