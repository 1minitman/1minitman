import { Button, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { Frame } from './auth/frame';
import { BadgeCard } from './billing/badge-card';
import { WEB_PAYMENTS_FLAG } from './lib/billing';
import { useConfig } from './maintenance/store';
import { api, session } from './lib/api';
import { t } from './lib/i18n';
import { needsAccountStatusNote, type AccountStatus } from './lib/sign-in';

// Scope (OD-15): billing only. The Black Badge pay step, Premium / Gold checkout and plan
// management are added here as the billing API lands. No member features, ever.
export const Home = ({ accountStatus }: { accountStatus: AccountStatus }) => {
  // P-0903: web payments open with the config flag (the API itself gates on its env).
  const webPayments = useConfig().flags[WEB_PAYMENTS_FLAG] === true;
  const signOut = useMutation({
    // Sign-out ends the session even when the API cannot be reached: the access token is
    // dropped here, and the cookie ends at its expiry or the next refresh's refusal.
    mutationFn: () => api.POST('/v1/auth/logout').catch(() => undefined),
    onSettled: () => session.signOut(),
  });
  return (
    <Frame title="Plan and billing" step="home" data-testid="home">
      {webPayments ? (
        <BadgeCard />
      ) : (
        <p className="text-fg-2" data-testid="home.notOpen">
          {t('web.billing.notOpen')}
        </p>
      )}
      {needsAccountStatusNote(accountStatus) ? (
        <Notice tone="info" title={t('web.auth.status.useApp')} />
      ) : null}
      <Button
        variant="secondary"
        loading={signOut.isPending}
        data-testid="home.signOut"
        onClick={() => signOut.mutate()}
      >
        {t('web.auth.signOut')}
      </Button>
    </Frame>
  );
};
