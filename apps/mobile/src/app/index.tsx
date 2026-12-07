import { Redirect } from 'expo-router';
import { Offline } from '@/components/entry/offline';
import { Splash } from '@/components/entry/splash';
import { StartFailed } from '@/components/entry/start-failed';
import { useBootstrap } from '@/lib/bootstrap';

/**
 * A0, the entry route. Splash while the app starts; A0·E when the phone has no connection;
 * the start-up error when a step fails for another reason; then the first screen. Until sign-in exists that is the tabs: MOD-02 decides here between
 * the welcome flow (A1), onboarding resume and the signed-in home.
 */
export default function Entry() {
  const bootstrap = useBootstrap();

  if (bootstrap.status === 'offline') return <Offline onRetry={bootstrap.retry} />;
  if (bootstrap.status === 'failed') {
    return <StartFailed error={bootstrap.error} onRetry={bootstrap.retry} />;
  }
  if (bootstrap.status === 'ready') return <Redirect href="/specs" />;
  return <Splash />;
}
