import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';

/**
 * Push permission and the Expo push token (MOD-03-MOB-05: the C7 primer). The only importer of
 * `expo-notifications`, so tests mock this file, not the native module.
 */

/** `push_tokens.os_permission` (MOD-11, GAP-MOD11-59): iOS quiet delivery is `provisional`. */
export type PushPermission = 'granted' | 'denied' | 'provisional';

type Response = Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;

/** What the system answered, as the API records it; null while the member has not been asked. */
export const permissionOf = (response: Response): PushPermission | null => {
  if (response.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL) {
    return 'provisional';
  }
  if (response.granted) return 'granted';
  if (response.status === Notifications.PermissionStatus.UNDETERMINED) return null;
  return 'denied';
};

/** The query key of `pushAccess`: C7 makes it stale once the system has answered (P-1192). */
export const PUSH_ACCESS_KEY = ['permissions', 'push'] as const;

/** What the member allowed so far, without asking: null while the system has never asked (D5). */
export const pushAccess = async (): Promise<PushPermission | null> =>
  permissionOf(await Notifications.getPermissionsAsync());

/** The system prompt (only after C7's primer). */
export const askForPush = async (): Promise<PushPermission> =>
  permissionOf(await Notifications.requestPermissionsAsync()) ?? 'denied';

/** The EAS project the token belongs to (app.config.ts `extra.eas.projectId`, public). */
const projectId = (): string | null => {
  const eas = (Constants.expoConfig?.extra as { eas?: { projectId?: unknown } } | undefined)?.eas;
  return typeof eas?.projectId === 'string' && eas.projectId ? eas.projectId : null;
};

/**
 * This device's Expo push token, or null when none can be had: no project id, or the platform
 * refused it. On Android the token needs the project's FCM credentials on EAS, the owner's
 * hosted step (GAP-MOD03-106, PLACEHOLDER); until they exist, push is simply not registered.
 */
export const pushToken = async (): Promise<string | null> => {
  const id = projectId();
  if (!id) return null;
  try {
    return (await Notifications.getExpoPushTokenAsync({ projectId: id })).data;
  } catch {
    return null;
  }
};
