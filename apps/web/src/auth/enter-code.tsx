import { Button, Field, Notice, TextInput } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { cleanCode, clock, codeMessage, codeSentText, isCompleteCode } from '../lib/sign-in';
import { BackButton } from './back-button';
import { ENDED } from './confirm-device';
import { Frame } from './frame';
import type { PendingSignIn, SentCode, Signed, Step } from './steps';
import { useNow } from './use-now';

export interface EnterCodeProps {
  pending: PendingSignIn;
  sent: SentCode;
  go: (step: Step) => void;
  signed: (signed: Signed) => void;
}

/**
 * L3 Enter the code, from the mobile board (GAP-MOD03-82). One box takes the six digits, so a
 * browser's one-time-code fill and a paste both land whole. The board's WhatsApp and voice-call
 * hint is for the phone's keyboard suggestion, so the web offers "Use another way" back to L2.
 */
export const EnterCode = ({ pending, sent, go, signed }: EnterCodeProps) => {
  const [code, setCode] = useState('');
  const [current, setCurrent] = useState(sent);
  const [fieldError, setFieldError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const now = useNow(true);
  const resendIn = new Date(current.resendAt).getTime() - now;

  const back = (notice?: string) => go({ kind: 'confirmDevice', pending, notice });

  const refused = (error: unknown) => {
    const problem = problemOf(error);
    if (problem.reason === 'locked' && problem.until) {
      go({ kind: 'locked', until: problem.until });
      return true;
    }
    if (ENDED.has(problem.reason)) {
      go({ kind: 'signIn', notice: problemMessage(problem) });
      return true;
    }
    return false;
  };

  const verify = useMutation({
    mutationFn: (typed: string) =>
      call(
        api.POST('/v1/auth/device/verify', { body: { pending_token: pending.token, code: typed } }),
      ),
    onSuccess: (answer) =>
      signed({ accessToken: answer.access_token, accountStatus: answer.account_status }),
    onError: (error) => {
      if (refused(error)) return;
      const problem = problemOf(error);
      setCode('');
      if (problem.reason === 'code_expired') {
        back(problemMessage(problem));
        return;
      }
      if (problem.reason === 'code_wrong') {
        setFieldError(codeMessage(problem, current.channel));
        document.getElementById('enter-code')?.focus();
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const resend = useMutation({
    mutationFn: () =>
      call(
        api.POST('/v1/auth/device/start', {
          body: { pending_token: pending.token, channel: current.channel },
        }),
      ),
    onSuccess: (again) => {
      setCurrent({
        channel: current.channel,
        destinationHint: again.destination_hint,
        resendAt: again.resend_at,
        expiresAt: again.expires_at,
      });
      setFieldError(undefined);
      setMessage(undefined);
    },
    onError: (error) => {
      if (refused(error)) return;
      setMessage(problemMessage(problemOf(error)));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (verify.isPending) return;
    setMessage(undefined);
    if (!isCompleteCode(code)) {
      setFieldError(t('auth.enterCode.incomplete'));
      document.getElementById('enter-code')?.focus();
      return;
    }
    setFieldError(undefined);
    verify.mutate(code);
  };

  return (
    <Frame
      title={t('auth.enterCode.title')}
      lead={codeSentText(current.channel, current.destinationHint, current.expiresAt, now)}
      step="enterCode"
      back={<BackButton onBack={() => back()} />}
      data-testid="enterCode"
    >
      {message ? (
        <div data-testid="enterCode.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field id="enter-code" label={t('auth.enterCode.label')} required error={fieldError}>
          {(control) => (
            <TextInput
              {...control}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={12}
              className="tracking-[0.4em] tabular-nums"
              data-testid="enterCode.code"
              value={code}
              readOnly={verify.isPending}
              onChange={(event) => setCode(cleanCode(event.target.value))}
            />
          )}
        </Field>
        <Button type="submit" loading={verify.isPending} data-testid="enterCode.verify">
          {t('auth.enterCode.verify')}
        </Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {resendIn > 0 ? (
          <p className="text-body-sm text-fg-2" data-testid="enterCode.resendIn">
            {t('auth.enterCode.resendIn', { time: clock(resendIn) })}
          </p>
        ) : (
          <Button
            variant="ghost"
            size="compact"
            loading={resend.isPending}
            data-testid="enterCode.resend"
            onClick={() => resend.mutate()}
          >
            {t('auth.enterCode.resend')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="compact"
          data-testid="enterCode.useAnother"
          onClick={() => back()}
        >
          {t('auth.enterCode.useAnother')}
        </Button>
      </div>
    </Frame>
  );
};
