import * as Location from 'expo-location';

/**
 * The device's location, foreground only (MOD-03-MOB-05: C6 and OB3). The only importer of
 * `expo-location`, so tests mock this file, not the native module. The point is sent to
 * `PUT /v1/me/location`, which snaps it to 0.01° before storing it (GAP-MOD03-55); nothing here
 * keeps it.
 */

/** What the member allowed: the C6 primer's answer and OB3's cause read from it. */
export type LocationAccess =
  | { state: 'granted'; precise: boolean }
  | { state: 'denied'; canAskAgain: boolean }
  | { state: 'undetermined' };

type Response = Awaited<ReturnType<typeof Location.getForegroundPermissionsAsync>>;

/** Precise unless the platform says approximate (iOS "reduced", Android "coarse"). */
export const accessOf = (response: Response): LocationAccess => {
  if (response.granted) {
    const precise = response.ios?.accuracy !== 'reduced' && response.android?.accuracy !== 'coarse';
    return { state: 'granted', precise };
  }
  if (response.status === Location.PermissionStatus.UNDETERMINED) return { state: 'undetermined' };
  return { state: 'denied', canAskAgain: response.canAskAgain };
};

/** What the member allowed so far, without asking. */
export const locationAccess = async (): Promise<LocationAccess> =>
  accessOf(await Location.getForegroundPermissionsAsync());

/** Whether the device's location services are on at all (OB3's `off`, P-1192). */
export const servicesOn = (): Promise<boolean> => Location.hasServicesEnabledAsync();

/** The system prompt (only after C6's primer). */
export const askForLocation = async (): Promise<LocationAccess> =>
  accessOf(await Location.requestForegroundPermissionsAsync());

/** Where the device is now: a city-level fix is enough (the API rounds it to ~1 km). */
export const currentPoint = async (): Promise<{ latitude: number; longitude: number }> => {
  const position = await Location.getCurrentPositionAsync({
    accuracy: Location.LocationAccuracy.Balanced,
  });
  return { latitude: position.coords.latitude, longitude: position.coords.longitude };
};
