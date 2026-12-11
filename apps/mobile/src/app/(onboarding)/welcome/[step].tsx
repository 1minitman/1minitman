import { Redirect, useLocalSearchParams } from 'expo-router';
import { IntroSample } from '@/components/welcome/intro-sample';
import { WelcomeFrame } from '@/components/welcome/welcome-frame';
import { WELCOME_STEPS, welcomeRoute } from '@/lib/auth/welcome-routes';

/** The step in the address, or null when it is not one of A1–A4. */
export const welcomeStep = (value: string | string[] | undefined): number | null => {
  const step = Number(Array.isArray(value) ? value[0] : value);
  return Number.isInteger(step) && step >= 1 && step <= WELCOME_STEPS ? step : null;
};

/**
 * A1–A4, the welcome screens (MOD-03-MOB-02): where a device with no session starts. A2's and
 * A4's pictures and A1's portraits are not in the app yet (GAP-MOD03-97); A3's intro sample is.
 */
export default function Welcome() {
  const step = welcomeStep(useLocalSearchParams<{ step: string }>().step);
  if (step === null) return <Redirect href={welcomeRoute(1) as never} />;
  return step === 3 ? (
    <WelcomeFrame step={3} hero={<IntroSample />} heroIsLink={false} />
  ) : (
    <WelcomeFrame step={step} />
  );
}
