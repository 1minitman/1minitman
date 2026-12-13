import { Stack } from 'expo-router';

/** The sign-up screens (MOD-03-MOB-03 to -05): each draws its own SignUpProgress header. */
export default function OnboardingLayout() {
  return <Stack screenOptions={{ headerShown: false }} />;
}
