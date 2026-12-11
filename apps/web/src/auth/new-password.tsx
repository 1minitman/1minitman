import { Button, Field, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { counted, t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { isLongEnough, newPasswordMessage, passwordMinLength, resetEnded } from '../lib/reset';
import { useConfig } from '../maintenance/store';
import { BackButton } from './back-button';
import { Frame } from './frame';
import { PasswordInput } from './password-input';
import type { Step } from './steps';

export interface NewPasswordProps {
  token: string;
  go: (step: Step) => void;
  /** The reset signed this browser in: the access token (the refresh token is in the cookie). */
  signedIn: (accessToken: string) => void;
}

/**
 * R3 Create a new password, from the mobile board (GAP-MOD03-84). The rules shown are the ones
 * the API applies: the minimum length from the config, and the breached-password check, which
 * only the API can make. A reset always ends every other session, so R3's "Sign me out on other
 * devices" switch is left out, with the "Letters and numbers" rule and the meter (GAP-MOD03-85).
 */
export const NewPassword = ({ token, go, signedIn }: NewPasswordProps) => {
  const min = passwordMinLength(useConfig().settings);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<{ password?: string; confirm?: string }>({});
  const [message, setMessage] = useState<string>();

  const complete = useMutation({
    mutationFn: (newPassword: string) =>
      call(
        api.POST('/v1/auth/password/reset/complete', {
          body: { reset_token: token, new_password: newPassword },
        }),
      ),
    onSuccess: (answer) => {
      signedIn(answer.access_token);
      go({ kind: 'resetDone' });
    },
    onError: (error) => {
      const problem = problemOf(error);
      if (resetEnded(problem)) {
        go({ kind: 'resetStart', notice: problemMessage({ ...problem, reason: 'code_expired' }) });
        return;
      }
      if (problem.reason === 'validation') {
        setErrors({ password: newPasswordMessage(problem, min) });
        document.getElementById('new-password')?.focus();
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (complete.isPending) return;
    setMessage(undefined);
    const label = t('auth.newPassword.label');
    const found = {
      ...(password === ''
        ? { password: t('error.field.required', { label }) }
        : !isLongEnough(password, min)
          ? { password: t('error.field.too_short', { label, min: min ?? '' }) }
          : {}),
      ...(confirm !== password ? { confirm: t('auth.newPassword.mismatch') } : {}),
    };
    setErrors(found);
    if (found.password || found.confirm) {
      document.getElementById(found.password ? 'new-password' : 'confirm-password')?.focus();
      return;
    }
    complete.mutate(password);
  };

  return (
    <Frame
      title={t('auth.newPassword.title')}
      lead={t('auth.newPassword.body')}
      step="resetPassword"
      back={<BackButton onBack={() => go({ kind: 'resetStart' })} />}
      data-testid="newPassword"
    >
      {message ? (
        <div data-testid="newPassword.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field
          id="new-password"
          label={t('auth.newPassword.label')}
          required
          error={errors.password}
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="new-password"
              autoComplete="new-password"
              maxLength={1024}
              toggleTestId="newPassword.password.toggle"
              data-testid="newPassword.password"
              value={password}
              readOnly={complete.isPending}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        <ul className="flex flex-col gap-1 text-body-sm text-fg-2" data-testid="newPassword.rules">
          {min !== undefined ? (
            <li>{counted('auth.newPassword.ruleLength', min, { count: min })}</li>
          ) : null}
          <li>{t('auth.newPassword.ruleBreached')}</li>
        </ul>
        <Field
          id="confirm-password"
          label={t('auth.newPassword.confirm')}
          required
          error={errors.confirm}
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="confirm-password"
              autoComplete="new-password"
              maxLength={1024}
              toggleTestId="newPassword.confirm.toggle"
              data-testid="newPassword.confirm"
              value={confirm}
              readOnly={complete.isPending}
              onChange={(event) => setConfirm(event.target.value)}
            />
          )}
        </Field>
        <Button type="submit" loading={complete.isPending} data-testid="newPassword.save">
          {t('auth.newPassword.save')}
        </Button>
      </form>
    </Frame>
  );
};
