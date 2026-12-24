import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';
import { ENTITLEMENTS_KEY, type MeEntitlements } from '@/lib/profile';
import { planGained } from '@/lib/upgrade';

type Plan = MeEntitlements['plan'];

/**
 * Opens P6 or GD6 when the member's plan rises to Premium or Gold (P-0915). It watches the
 * entitlements the app already reads: `entitlements.changed` refreshes them, and so does coming
 * back to the app after paying on the web (the socket's resync). The first reading is only a
 * baseline, and the baseline is dropped when the entitlements are (sign-out), so a member who
 * already holds a plan never sees "your plan is active" again.
 */
export const PlanActivation = () => {
  const queryClient = useQueryClient();
  const router = useRouter();
  const last = useRef<Plan | null>(null);

  useEffect(() => {
    const cache = queryClient.getQueryCache();
    const seen = () => {
      const now = queryClient.getQueryData<MeEntitlements>(ENTITLEMENTS_KEY)?.plan ?? null;
      const gained = planGained(last.current, now);
      last.current = now;
      if (gained) router.push(`/upgrade/active?plan=${gained}`);
    };
    seen();
    return cache.subscribe((event) => {
      if (event.query.queryKey[0] !== ENTITLEMENTS_KEY[0]) return;
      if (event.query.queryKey[1] !== ENTITLEMENTS_KEY[1]) return;
      if (event.type === 'removed') {
        last.current = null;
        return;
      }
      if (event.type === 'updated') seen();
    });
  }, [queryClient, router]);

  return null;
};
