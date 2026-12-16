import * as Device from 'expo-device';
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

/** The parts of `expo-device` read here; tests pass their own. */
export interface DeviceSource {
  modelName: string | null;
  osName: string | null;
  osVersion: string | null;
}

/** The API refuses longer values (`DeviceDetailsSchema`, TRX-182). */
const MODEL_MAX = 100;
const OS_VERSION_MAX = 40;

const clean = (value: string | null | undefined, max: number): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

/**
 * The phone's model and system version, as the API takes them (`device`, TRX-182): for example
 * `{ model: "iPhone 15", os_version: "iOS 18.2" }`. Shown only, in the new-device notice (N18) and
 * the device list, never used for a decision. What the phone does not say is left out; nothing at
 * all gives `undefined`, and the field is not sent.
 */
export const deviceDetails = (
  source: DeviceSource = Device,
): { model?: string; os_version?: string } | undefined => {
  const model = clean(source.modelName, MODEL_MAX);
  const system = [source.osName?.trim(), source.osVersion?.trim()].join(' ');
  const osVersion = clean(system, OS_VERSION_MAX);
  if (!model && !osVersion) return undefined;
  return { ...(model ? { model } : {}), ...(osVersion ? { os_version: osVersion } : {}) };
};

/**
 * What every sign-in, sign-up and verify request says about this device (MOD-03-MOB-02 to -07,
 * P-0362): spread it into the request body. `device` is left out when the phone says nothing.
 */
export const signInDevice = async (
  source: DeviceSource = Device,
): Promise<{ device_id: string; device?: { model?: string; os_version?: string } }> => {
  const device = deviceDetails(source);
  return { device_id: await deviceId(), ...(device ? { device } : {}) };
};
