import { Redirect, type Href } from 'expo-router';
import { useState } from 'react';
import { z } from 'zod';
import { Offline } from '@/components/entry/offline';
import { Splash } from '@/components/entry/splash';
import { StartFailed } from '@/components/entry/start-failed';
import { Ob1Blocking, UpdateRecommended } from '@/components/ob1/ob1-screen';
import { FALLBACK_ROUTE, destinationFor, routeFor } from '@/lib/auth/guards';
import { useBootstrap } from '@/lib/bootstrap';
import { markStarted, takePendingLink } from '@/lib/cold-start';
import { recheckConfig, useConfig, useConfigStore } from '@/lib/config';
import { DEFAULT_SNOOZE_DAYS, ob1StateOf, snooze, snoozed } from '@/lib/version-gate';
import { useSessionStore } from '@/stores/session';

const SNOOZE_DAYS = z.number().int().positive();

/**
 * A0, the entry route. Splash while the app starts (the session is restored then); A0·E when the
 * phone has no connection; the start-up error when a step fails for another reason; OB1 when the
 * configuration stops the start (a required update, a system too old to update, maintenance:
 * P-0719); then a recommended update once, unless "Not now" still holds on this device; then the
 * first screen, chosen by the member's account status and onboarding step (`destinationFor`).
 * A destination whose screens are not built yet keeps the tabs (GAP-MOD03-91).
 */
export default function Entry() {
  const bootstrap = useBootstrap();
  const member = useSessionStore((state) => state.member);
  const config = useConfigStore((state) => state.config);
  const snoozeDays = useConfig(
    'app.recommended_update_snooze_days',
    SNOOZE_DAYS,
    DEFAULT_SNOOZE_DAYS,
  );
  const [later, setLater] = useState(false);
  const [startedAt] = useState(() => Date.now());
  const state = ob1StateOf(config);

  if (bootstrap.status === 'offline') return <Offline onRetry={bootstrap.retry} />;
  if (bootstrap.status === 'failed') {
    return <StartFailed error={bootstrap.error} onRetry={bootstrap.retry} />;
  }
  if (bootstrap.status === 'gated' && state) {
    return <Ob1Blocking state={state} check={() => recheckConfig()} onCleared={bootstrap.retry} />;
  }
  if (bootstrap.status === 'ready') {
    if (state?.kind === 'recommended' && !later && !snoozed(state.update.latest, startedAt)) {
      return (
        <UpdateRecommended
          update={state.update}
          onLater={() => {
            snooze(state.update.latest, snoozeDays, Date.now());
            setLater(true);
          }}
        />
      );
    }
    // P-1045: the start-up has run; a link that started the app continues there, for a member
    // whose account opens the app (anyone else goes where their status sends them first).
    markStarted();
    const destination = destinationFor(member);
    const link = destination.area === 'home' ? takePendingLink() : null;
    return <Redirect href={(link ?? routeFor(destination) ?? FALLBACK_ROUTE) as Href} />;
  }
  return <Splash />;
}
