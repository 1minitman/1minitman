import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { cleanCode, clock, codeSentText, isCompleteCode } from '../lib/sign-in';
import { BackButton } from './back-button';
import { Frame } from './frame';
import type { ResetCode as Sent, Step } from './steps';
import { useNow } from './use-now';

export interface ResetCodeProps {
  email: string;
  sent: Sent;
  go: (step: Step) => void;
}

/**
 * The reset code. There is no R2 board, so this is L3's flow and words with the code sent by
 * e-mail (GAP-MOD03-84). A right code answers a single-use reset token for R3.
 */
export const ResetCode = ({ email, sent, go }: ResetCodeProps) => {
  const [code, setCode] = useState('');
  const [current, setCurrent] = useState(sent);
  const [fieldError, setFieldError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const now = useNow(true);
  const resendIn = new Date(current.resendAt).getTime() - now;

  const back = (notice?: string) => go({ kind: 'resetStart', email, notice });
  const locked = (error: unknown) => {
    const problem = problemOf(error);
    if (problem.reason === 'locked' && problem.until) {
      go({ kind: 'locked', until: problem.until });
      return true;
    }
    return false;
  };

  const verify = useMutation({
    mutationFn: (typed: string) =>
      call(api.POST('/v1/auth/password/reset/verify', { body: { email, code: typed } })),
    onSuccess: (answer) => go({ kind: 'resetPassword', token: answer.reset_token }),
    onError: (error) => {
      if (locked(error)) return;
      const problem = problemOf(error);
      setCode('');
      if (problem.reason === 'code_expired') {
        back(problemMessage(problem));
        return;
      }
      if (problem.reason === 'code_wrong') {
        setFieldError(problemMessage(problem));
        document.getElementById('reset-code')?.focus();
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const resend = useMutation({
    mutationFn: () => call(api.POST('/v1/auth/password/reset/start', { body: { email } })),
    onSuccess: (again) => {
      setCurrent({ resendAt: again.resend_at, expiresAt: again.expires_at });
      setFieldError(undefined);
      setMessage(undefined);
    },
    onError: (error) => {
      if (locked(error)) return;
      setMessage(problemMessage(problemOf(error)));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (verify.isPending) return;
    setMessage(undefined);
    if (!isCompleteCode(code)) {
      setFieldError(t('auth.enterCode.incomplete'));
      document.getElementById('reset-code')?.focus();
      return;
    }
    setFieldError(undefined);
    verify.mutate(code);
  };

  return (
    <Frame
      title={t('auth.enterCode.title')}
      lead={codeSentText('email', email, current.expiresAt, now)}
      step="resetCode"
      back={<BackButton onBack={() => back()} />}
      data-testid="resetCode"
    >
      {message ? (
        <div data-testid="resetCode.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field id="reset-code" label={t('auth.enterCode.label')} required error={fieldError}>
          {(control) => (
            <TextInput
              {...control}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              className="tracking-[0.4em] tabular-nums"
              data-testid="resetCode.code"
              value={code}
              readOnly={verify.isPending}
              onChange={(event) => setCode(cleanCode(event.target.value))}
            />
          )}
        </Field>
        <Button type="submit" loading={verify.isPending} data-testid="resetCode.verify">
          {t('auth.enterCode.verify')}
        </Button>
      </form>
      {resendIn > 0 ? (
        <p className="text-body-sm text-fg-2" data-testid="resetCode.resendIn">
          {t('auth.enterCode.resendIn', { time: clock(resendIn) })}
        </p>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          loading={resend.isPending}
          data-testid="resetCode.resend"
          onClick={() => resend.mutate()}
        >
          {t('auth.enterCode.resend')}
        </Button>
      )}
    </Frame>
  );
};
