import { Button, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { Frame } from './auth/frame';
import { api, session } from './lib/api';
import { t } from './lib/i18n';
import { needsAccountStatusNote, type AccountStatus } from './lib/sign-in';

// Scope (OD-15): billing only. The Black Badge pay step, Premium / Gold checkout and plan
// management are added here as the billing API lands. No member features, ever.
export const Home = ({ accountStatus }: { accountStatus: AccountStatus }) => {
  const signOut = useMutation({
    // Sign-out ends the session even when the API cannot be reached: the access token is
    // dropped here, and the cookie ends at its expiry or the next refresh's refusal.
    mutationFn: () => api.POST('/v1/auth/logout').catch(() => undefined),
    onSettled: () => session.signOut(),
  });
  return (
    <Frame title="Plan and billing" step="home" data-testid="home">
      <p className="text-fg-2">
        Web billing is not open yet. Manage your plan in the 1minitman app for now.
      </p>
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
