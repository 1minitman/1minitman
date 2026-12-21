import { Redirect, Stack } from 'expo-router';
import { useSessionStore } from '@/stores/session';

/**
 * H6's group (MOD-05-MOB-01, P-0715): a suspended or banned member stays here. No header, no back
 * gesture, no tabs; the way out is the sanction ending or signing out. When the session ends
 * (signed out, or the server ended it), A0 takes over and leads to sign-in.
 */
export default function BlockedLayout() {
  const member = useSessionStore((state) => state.member);
  if (!member) return <Redirect href="/" />;
  return <Stack screenOptions={{ headerShown: false, gestureEnabled: false }} />;
}
