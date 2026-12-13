import { Redirect } from 'expo-router';
import { Offline } from '@/components/entry/offline';
import { Splash } from '@/components/entry/splash';
import { StartFailed } from '@/components/entry/start-failed';
import { FALLBACK_ROUTE, destinationFor, routeFor } from '@/lib/auth/guards';
import { useBootstrap } from '@/lib/bootstrap';
import { useSessionStore } from '@/stores/session';

/**
 * A0, the entry route. Splash while the app starts (the session is restored then); A0·E when the
 * phone has no connection; the start-up error when a step fails for another reason; then the
 * first screen, chosen by the member's account status and onboarding step (`destinationFor`).
 * A destination whose screens are not built yet keeps the tabs (GAP-MOD03-91).
 */
export default function Entry() {
  const bootstrap = useBootstrap();
  const member = useSessionStore((state) => state.member);

  if (bootstrap.status === 'offline') return <Offline onRetry={bootstrap.retry} />;
  if (bootstrap.status === 'failed') {
    return <StartFailed error={bootstrap.error} onRetry={bootstrap.retry} />;
  }
  if (bootstrap.status === 'ready') {
    return <Redirect href={routeFor(destinationFor(member)) ?? FALLBACK_ROUTE} />;
  }
  return <Splash />;
}
