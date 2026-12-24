import { Button, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { Frame } from './auth/frame';
import { BadgeCard } from './billing/badge-card';
import { ChoosePlan } from './billing/choose-plan';
import { TrialCard } from './billing/trial-card';
import { ManagePlan } from './billing/manage-plan';
import { MoveUp } from './billing/move-up';
import { Payments } from './billing/payments';
import { PlanCard } from './billing/plan-card';
import { WEB_PAYMENTS_FLAG } from './lib/billing';
import { useConfig } from './maintenance/store';
import { api, session } from './lib/api';
import { t } from './lib/i18n';
import { needsAccountStatusNote, type AccountStatus } from './lib/sign-in';

// Scope (OD-15): billing only. BL1 and BL2 (P-0904) are always shown; the flag gates the payment
// actions (the Black Badge pay step, P-0903). No member features, ever.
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
    <Frame title={t('web.billing.title')} step="home" data-testid="home">
      {/* P-0904: BL1 and BL2 are reads, shown whatever the flag says (coordinator, 23 Dec 2026). */}
      <PlanCard />
      {webPayments ? (
        <>
          <BadgeCard />
          {/* P-0905: starting Premium or Gold, for a member with no live plan. */}
          {/* P-0920: the Premium free trial (B11, BL7), above the plan offers. */}
          <TrialCard />
          <ChoosePlan />
          {/* P-0906: a live web Premium plan moving up to Gold, with GD5's preview. */}
          <MoveUp />
          {/* P-0907: BL3, the switch down inside it, and paying again in grace (web plans only). */}
          <ManagePlan />
        </>
      ) : (
        <p className="text-fg-2" data-testid="home.notOpen">
          {t('web.billing.notOpen')}
        </p>
      )}
      <Payments />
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
