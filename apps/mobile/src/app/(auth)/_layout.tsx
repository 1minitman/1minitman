import { Stack } from 'expo-router';

/** The sign-in screens (MOD-03-MOB-06): L1, L2, L3, L4 and X1, each drawing its own header. */
export default function AuthLayout() {
  return <Stack screenOptions={{ headerShown: false }} />;
}
