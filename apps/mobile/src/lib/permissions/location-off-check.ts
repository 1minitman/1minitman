import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { locationAccess, servicesOn } from './location';

/** OB3 when location was on and is now off (MOD-03 plan: "Location off, checked on app resume"). */
export const LOCATION_OFF_ROUTE = '/permissions/location?cause=off';

/** Location is on: the app may use it and the device's location services are on. */
const locationOn = async (): Promise<boolean> => {
  const [access, services] = await Promise.all([locationAccess(), servicesOn()]);
  return access.state === 'granted' && services;
};

/**
 * P-1192 (TRX-966): OB3's `off`, checked each time the app comes back to the foreground. It opens
 * only when location was on at the last check and is off now (the member turned it off in
 * Settings, or turned location services off), so a member who chose a city, or said no at C6, is
 * never sent there. It never asks the system; a failed read changes nothing.
 */
export const useLocationOffCheck = () => {
  const router = useRouter();
  useEffect(() => {
    let last: boolean | null = null;
    let live = true;
    // One check at a time: a resume while the first read is out would otherwise open OB3 twice.
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      let now: boolean;
      try {
        now = await locationOn();
      } catch {
        return;
      } finally {
        busy = false;
      }
      if (!live) return;
      if (last === true && !now) router.push(LOCATION_OFF_ROUTE);
      last = now;
    };
    void check();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void check();
    });
    return () => {
      live = false;
      subscription.remove();
    };
  }, [router]);
};
