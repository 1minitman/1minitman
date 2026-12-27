import {
  Button,
  CopyButton,
  Field,
  Notice,
  StatusBadge,
  TextInput,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { encode } from 'uqr';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { linkClass } from './auth-frame';
import { isStepUpCancelled, useStepUpRun } from './step-up';
import { PasskeyError, createPasskey, passkeysSupported } from './webauthn';

// The API's bound on a factor label (AdminPasskeyRegisterStart, AdminTotpStart).
const LABEL_MAX = 60;

interface Notification {
  title: string;
  body?: string;
}

/** The QR code as plain squares: dark on light in either theme (`.qr-code`), so a phone can read it. */
const QrCode = ({ value }: { value: string }) => {
  const { size, data } = useMemo(() => encode(value, { border: 2 }), [value]);
  return (
    <svg
      role="img"
      aria-label={t('admin.enrol.qr_label')}
      data-testid="factor.qr"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="qr-code size-44 rounded-sm border"
    >
      {data.flatMap((row, y) =>
        row.map((dark, x) =>
          dark ? (
            <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="currentColor" />
          ) : null,
        ),
      )}
    </svg>
  );
};

interface TotpSetup {
  factor_id: string;
  secret: string;
  otpauth_uri: string;
}

export interface AddFactorProps {
  /** `passkeys_enabled` from `GET /me`: false where this environment has no console origin. */
  passkeysEnabled: boolean;
  /** Called once a factor is confirmed. */
  onAdded: () => void;
  /** Reports the step shown, so the page can change its title. */
  onStep?: (step: 'choose' | 'app') => void;
}

/**
 * Adding a sign-in method (admin spec A02): a passkey, or an authenticator app with its QR
 * code and setup key. Used during setup and on "Your security", where the API may first ask
 * for a fresh check ("Confirm it's you", admin spec A03): the write is then sent again.
 */
export const AddFactor = ({ passkeysEnabled, onAdded, onStep }: AddFactorProps) => {
  const [passkeyLabel, setPasskeyLabel] = useState('');
  const [appLabel, setAppLabel] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<TotpSetup>();
  const [secretShown, setSecretShown] = useState(false);
  const [notice, setNotice] = useState<Notification>();
  const [labelError, setLabelError] = useState<'passkey' | 'app'>();
  const [codeError, setCodeError] = useState<string>();
  // P-1080 (TRX-856): a refused send moves focus to the first invalid field.
  const { focusInvalid } = useInvalidSubmit();
  const canPasskey = passkeysEnabled && passkeysSupported();
  const optionsKey = useActionKey();
  const verifyKey = useActionKey();
  const startKey = useActionKey();
  const confirmKey = useActionKey();
  const fresh = useStepUpRun();
  const action = t('admin.step_up.action_add_method');

  const fail = (error: unknown, fallbackTitle: string) => {
    // "Confirm it's you" was closed: nothing was done, and the form is as it was.
    if (isStepUpCancelled(error)) return;
    setNotice({ title: fallbackTitle, body: problemMessage(problemOf(error)) });
  };

  const passkey = useMutation({
    mutationFn: async (label: string) => {
      const start = { label };
      const options = await fresh(
        () =>
          optionsKey.run(start, (header) =>
            call(
              api.POST('/admin/v1/me/mfa/webauthn/register/options', {
                body: start,
                params: { header },
              }),
            ),
          ),
        action,
      );
      const attestation = await createPasskey(options);
      return fresh(
        () =>
          verifyKey.run(attestation, (header) =>
            call(
              api.POST('/admin/v1/me/mfa/webauthn/register/verify', {
                body: attestation as never,
                params: { header },
              }),
            ),
          ),
        action,
      );
    },
    onSuccess: onAdded,
    onError: (error: unknown) => {
      if (isStepUpCancelled(error)) return;
      if (error instanceof PasskeyError || problemOf(error).reason === 'duplicate') {
        const duplicate = !(error instanceof PasskeyError) || error.failure === 'duplicate';
        setNotice({
          title: t('admin.enrol.passkey_failed_title'),
          body: duplicate
            ? t('admin.enrol.passkey_duplicate')
            : t('admin.enrol.passkey_failed_body'),
        });
        return;
      }
      fail(error, t('admin.enrol.passkey_failed_title'));
    },
  });

  const start = useMutation({
    mutationFn: (label: string) => {
      const body = { label };
      return fresh(
        () =>
          startKey.run(body, (header) =>
            call<TotpSetup>(api.POST('/admin/v1/me/mfa/totp/start', { body, params: { header } })),
          ),
        action,
      );
    },
    onSuccess: (data) => {
      setSetup(data);
      setCode('');
      setSecretShown(false);
      onStep?.('app');
    },
    onError: (error) => {
      if (isStepUpCancelled(error)) return;
      const problem = problemOf(error);
      // P-1021 (C4): the break-glass account adds no app; it signs in with its hardware key only.
      if (problem.reason === 'illegal_state' && problem.cause === 'break_glass') {
        setNotice({
          title: t('admin.security.action_failed'),
          body: t('admin.enrol.break_glass_key_only'),
        });
        return;
      }
      fail(error, t('admin.security.action_failed'));
    },
  });

  const confirm = useMutation({
    mutationFn: (input: { factor_id: string; code: string }) =>
      fresh(
        () =>
          confirmKey.run(input, (header) =>
            call(api.POST('/admin/v1/me/mfa/totp/confirm', { body: input, params: { header } })),
          ),
        action,
      ),
    onSuccess: onAdded,
    onError: (error) => {
      if (isStepUpCancelled(error)) return;
      const problem = problemOf(error);
      // P-1021 (C4): the setup is gone (404) or already confirmed (409): back to the start, saying
      // so, since no code can confirm it now.
      if (problem.status === 404 || problem.status === 409) {
        setSetup(undefined);
        setCode('');
        setCodeError(undefined);
        onStep?.('choose');
        setNotice({
          title: t('admin.enrol.setup_gone_title'),
          body: t(
            problem.cause === 'break_glass'
              ? 'admin.enrol.break_glass_key_only'
              : 'admin.enrol.setup_gone_body',
          ),
        });
        return;
      }
      if (problem.reason === 'code_wrong' || problem.reason === 'validation') {
        setCodeError(t('admin.auth.code_wrong_title'));
        focusInvalid();
        return;
      }
      fail(error, t('admin.security.action_failed'));
    },
  });

  const busy = passkey.isPending || start.isPending || confirm.isPending;

  const submitPasskey = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setNotice(undefined);
    const label = passkeyLabel.trim();
    if (label === '') {
      setLabelError('passkey');
      focusInvalid();
      return;
    }
    setLabelError(undefined);
    passkey.mutate(label);
  };

  const submitApp = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setNotice(undefined);
    const label = appLabel.trim();
    if (label === '') {
      setLabelError('app');
      focusInvalid();
      return;
    }
    setLabelError(undefined);
    start.mutate(label);
  };

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !setup) return;
    setNotice(undefined);
    const digits = code.replace(/\s/g, '');
    if (!/^\d{6}$/.test(digits)) {
      setCodeError(t('error.field.invalid_format', { label: t('admin.enrol.code6') }));
      focusInvalid();
      return;
    }
    setCodeError(undefined);
    confirm.mutate({ factor_id: setup.factor_id, code: digits });
  };

  const alert = notice ? (
    <Notice tone="error" title={notice.title}>
      {notice.body}
    </Notice>
  ) : null;

  if (setup) {
    return (
      <form
        noValidate
        onSubmit={submitCode}
        className="flex flex-col gap-4"
        data-testid="factor.app"
      >
        {alert}
        <QrCode value={setup.otpauth_uri} />
        <div className="text-body-sm">
          <p className="font-bold">{t('admin.enrol.cant_scan')}</p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {secretShown ? (
              <code className="font-code break-all" data-testid="factor.secret">
                {setup.secret}
              </code>
            ) : (
              <span className="text-fg-2">{t('admin.enrol.secret_hidden')}</span>
            )}
            <button
              type="button"
              className={linkClass}
              aria-label={t(secretShown ? 'admin.enrol.hide_key' : 'admin.enrol.show_key')}
              data-testid="factor.secret.toggle"
              onClick={() => setSecretShown((value) => !value)}
            >
              {t(secretShown ? 'admin.auth.hide' : 'admin.auth.show')}
            </button>
            <CopyButton
              value={setup.secret}
              label={t('admin.enrol.copy_key')}
              copiedLabel={t('admin.common.copied')}
            />
          </div>
        </div>
        <Field
          label={t('admin.enrol.code6')}
          requirement={t('admin.common.required')}
          required
          error={codeError}
        >
          {(control) => (
            <TextInput
              {...control}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              data-testid="factor.code"
              value={code}
              readOnly={confirm.isPending}
              onChange={(event) => {
                setCode(event.target.value);
                setCodeError(undefined);
              }}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            className="flex-1"
            loading={confirm.isPending}
            data-testid="factor.confirm"
          >
            {t('admin.enrol.confirm_continue')}
          </Button>
          <Button
            variant="secondary"
            disabled={confirm.isPending}
            onClick={() => {
              setSetup(undefined);
              setNotice(undefined);
              setCodeError(undefined);
              onStep?.('choose');
            }}
          >
            {t('admin.enrol.back')}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {alert}
      <form
        noValidate
        onSubmit={submitPasskey}
        aria-labelledby="factor-passkey-title"
        className="flex flex-col gap-3 rounded-sm border p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="factor-passkey-title" className="text-title">
            {t('admin.enrol.passkey')}
          </h2>
          <StatusBadge form="outline">{t('admin.enrol.recommended')}</StatusBadge>
        </div>
        <p className="text-body-sm text-fg-2">{t('admin.enrol.passkey_desc')}</p>
        {canPasskey ? (
          <>
            <Field
              label={t('admin.enrol.label')}
              requirement={t('admin.common.required')}
              required
              hint={t('admin.enrol.label_hint')}
              counter={{ value: passkeyLabel, max: LABEL_MAX }}
              error={
                labelError === 'passkey'
                  ? t('error.field.required', { label: t('admin.enrol.label') })
                  : undefined
              }
            >
              {(control) => (
                <TextInput
                  {...control}
                  name="passkey-label"
                  autoComplete="off"
                  maxLength={LABEL_MAX}
                  data-testid="factor.passkey.label"
                  value={passkeyLabel}
                  onChange={(event) => setPasskeyLabel(event.target.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              loading={passkey.isPending}
              disabled={busy && !passkey.isPending}
              data-testid="factor.passkey.create"
            >
              {t('admin.enrol.create_passkey')}
            </Button>
          </>
        ) : (
          <p className="text-body-sm font-bold" data-testid="factor.passkey.unavailable">
            {t('admin.enrol.passkey_unavailable')}
          </p>
        )}
      </form>
      <form
        noValidate
        onSubmit={submitApp}
        aria-labelledby="factor-app-title"
        className="flex flex-col gap-3 rounded-sm border p-4"
      >
        <h2 id="factor-app-title" className="text-title">
          {t('admin.enrol.app')}
        </h2>
        <p className="text-body-sm text-fg-2">{t('admin.enrol.app_desc')}</p>
        <Field
          label={t('admin.enrol.label')}
          requirement={t('admin.common.required')}
          required
          hint={t('admin.enrol.label_hint')}
          counter={{ value: appLabel, max: LABEL_MAX }}
          error={
            labelError === 'app'
              ? t('error.field.required', { label: t('admin.enrol.label') })
              : undefined
          }
        >
          {(control) => (
            <TextInput
              {...control}
              name="app-label"
              autoComplete="off"
              maxLength={LABEL_MAX}
              data-testid="factor.app.label"
              value={appLabel}
              onChange={(event) => setAppLabel(event.target.value)}
            />
          )}
        </Field>
        <Button
          type="submit"
          variant="secondary"
          loading={start.isPending}
          disabled={busy && !start.isPending}
          data-testid="factor.app.start"
        >
          {t('admin.enrol.set_up')}
        </Button>
      </form>
    </div>
  );
};
