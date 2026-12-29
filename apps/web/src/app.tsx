import { Spinner } from '@1minitman/ui-web';
import { useEffect, useState } from 'react';
import { ConfirmDevice } from './auth/confirm-device';
import { EnterCode } from './auth/enter-code';
import { LinkAccount } from './auth/link-account';
import { LinkCode } from './auth/link-code';
import { Locked } from './auth/locked';
import { NewPassword } from './auth/new-password';
import { NotLinked } from './auth/not-linked';
import { PasswordUpdated } from './auth/password-updated';
import { ResetCode } from './auth/reset-code';
import { ResetStart } from './auth/reset-start';
import { SignIn } from './auth/sign-in';
import type { Signed, Step } from './auth/steps';
import { PaymentReturn } from './billing/payment-return';
import { Home } from './home';
import { RETURN_PATH } from './lib/billing';
import { api, session } from './lib/api';
import { t, useCatalogue } from './lib/i18n';
import { applyMemberLocale, applySignedOutLocale } from './lib/locale';
import { problemMessage } from './lib/problem';
import { MaintenancePage } from './maintenance/maintenance-page';
import { readConfig, useConfig, useRecheck } from './maintenance/store';

/** A session that ended without the member asking says why (error.token_reuse and the rest). */
const endedNotice = (reason: string) =>
  ['token_reuse', 'session_expired'].includes(reason)
    ? problemMessage({ status: 401, reason })
    : undefined;

/**
 * The billing web app (OD-15): sign-in, then the billing pages. Boot reads the config first
 * (MOD-02-WEB-03: maintenance and read-only), then asks the API for a session with the refresh
 * cookie; with one, `GET /v1/me` gives the account's status (MOD-03-WEB-01a).
 */
export const App = () => {
  const [step, setStep] = useState<Step>({ kind: 'booting' });
  const config = useConfig();
  // A new locale or published catalogue renders every page again in its text (P-1090).
  useCatalogue();
  const [returning, setReturning] = useState(
    () => typeof window !== 'undefined' && window.location.pathname === RETURN_PATH,
  );
  useRecheck(config.maintenance);

  useEffect(() => {
    let live = true;
    const boot = async () => {
      await readConfig();
      const outcome = await session.refresh();
      if (!outcome.ok) {
        if (live) setStep({ kind: 'signIn', notice: endedNotice(outcome.reason) });
        return;
      }
      const me = await api.GET('/v1/me').catch(() => undefined);
      if (!live) return;
      if (me?.data) applyMemberLocale(me.data);
      setStep(
        me?.data
          ? { kind: 'home', accountStatus: me.data.status }
          : { kind: 'signIn', notice: problemMessage({ status: 0, reason: 'no_connection' }) },
      );
    };
    void boot();
    const stop = session.onSignedOut((reason) => {
      applySignedOutLocale();
      setStep({ kind: 'signIn', notice: endedNotice(reason) });
    });
    return () => {
      live = false;
      stop();
    };
  }, []);

  const signed = ({ accessToken, accountStatus }: Signed) => {
    session.signedIn(accessToken);
    setStep({ kind: 'home', accountStatus });
    // The sign-in answer does not carry `users.locale`; `GET /v1/me` does. Until it answers, the
    // pages stay in the signed-out locale.
    void api
      .GET('/v1/me')
      .then(({ data }) => {
        if (data) applyMemberLocale(data);
      })
      .catch(() => undefined);
  };

  // A paused app shows one page and no sign-in form, whatever step it was on.
  if (config.maintenance.mode === 'paused')
    return <MaintenancePage maintenance={config.maintenance} />;

  switch (step.kind) {
    case 'booting':
      return (
        <main className="flex min-h-dvh items-center justify-center" aria-busy="true">
          <Spinner />
          <span className="sr-only">{t('app.loading')}</span>
        </main>
      );
    case 'signIn':
      return <SignIn key={step.notice ?? ''} notice={step.notice} go={setStep} signed={signed} />;
    case 'locked':
      return <Locked until={step.until} email={step.email} go={setStep} />;
    case 'confirmDevice':
      return <ConfirmDevice pending={step.pending} notice={step.notice} go={setStep} />;
    case 'enterCode':
      return <EnterCode pending={step.pending} sent={step.sent} go={setStep} signed={signed} />;
    case 'home':
      // P-0903: Flutterwave sends the member back to /billing/return.
      if (returning)
        return (
          <PaymentReturn
            search={window.location.search}
            home={() => {
              window.history.replaceState(null, '', '/');
              setReturning(false);
            }}
          />
        );
      return <Home accountStatus={step.accountStatus} />;
    case 'resetStart':
      return (
        <ResetStart key={step.notice ?? ''} email={step.email} notice={step.notice} go={setStep} />
      );
    case 'resetCode':
      return <ResetCode email={step.email} sent={step.sent} go={setStep} />;
    case 'resetPassword':
      return (
        <NewPassword
          token={step.token}
          go={setStep}
          signedIn={(accessToken) => session.signedIn(accessToken)}
        />
      );
    case 'resetDone':
      return <PasswordUpdated go={setStep} />;
    case 'notLinked':
      return <NotLinked provider={step.provider} go={setStep} />;
    case 'linkAccount':
      return (
        <LinkAccount
          key={step.notice ?? ''}
          link={step.link}
          notice={step.notice}
          go={setStep}
          signed={signed}
        />
      );
    case 'linkCode':
      return <LinkCode link={step.link} sent={step.sent} go={setStep} signed={signed} />;
  }
};
