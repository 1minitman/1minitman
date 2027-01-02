import { Redirect, Stack } from 'expo-router';
import { useSessionStore } from '@/stores/session';

/**
 * AS4 and AS5's group (MOD-16-MOB-03, P-1433): once a deletion is set, no header, no back
 * gesture and no tabs. AS4 leads out by Close; AS5, reached before home on any sign-in while the
 * account is `deletion_pending` (rule 17), by Keep or by signing out. When the session ends, A0
 * takes over.
 */
export default function DeletionLayout() {
  const member = useSessionStore((state) => state.member);
  if (!member) return <Redirect href="/" />;
  return <Stack screenOptions={{ headerShown: false, gestureEnabled: false }} />;
}
