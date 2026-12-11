import { uuidv7 } from '../id';
import { SECURE_KEYS, secureStore } from '../storage/secure';

/**
 * The install's device identifier (GAP-MOD03-17, TRX-140): a random UUID made once and kept in
 * secure storage for the life of the install. It leaves the device only in the auth requests that
 * name `device_id`; the server keeps its SHA-256. Sign-out keeps it.
 */
export const deviceId = async (
  store: Pick<typeof secureStore, 'get' | 'set'> = secureStore,
  make: () => string = uuidv7,
): Promise<string> => {
  const known = await store.get(SECURE_KEYS.deviceId);
  if (known) return known;
  const made = make();
  await store.set(SECURE_KEYS.deviceId, made);
  return made;
};

/**
 * What a sign-in or sign-up request says about this device (MOD-03-MOB-02 to -07 call it). The
 * phone's model and OS version (`device: { model, os_version }`) join `device_id` here once the
 * API accepts them.
 */
export const signInDevice = async (): Promise<{ device_id: string }> => ({
  device_id: await deviceId(),
});
