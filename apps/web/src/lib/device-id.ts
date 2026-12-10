/**
 * This browser's device id (`device_id` on sign-in; rule 11). A random UUID kept in
 * localStorage, so the API knows the browser again and skips the new-device step after the
 * first one. It identifies the browser, not the person, and holds no secret.
 *
 * Where storage is blocked (some private windows) the id lasts for the page only: the sign-in
 * still works, with the new-device step each time.
 */
export const DEVICE_ID_KEY = '1minitman.device_id';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const createDeviceId = (
  storage: () => StorageLike | undefined,
  newId: () => string = () => crypto.randomUUID(),
) => {
  let fallback: string | undefined;
  return (): string => {
    try {
      const store = storage();
      if (store) {
        const kept = store.getItem(DEVICE_ID_KEY);
        if (kept && UUID.test(kept)) return kept;
        const made = newId();
        store.setItem(DEVICE_ID_KEY, made);
        return made;
      }
    } catch {
      // Storage refused (blocked or full): fall through to the page-only id.
    }
    fallback ??= newId();
    return fallback;
  };
};
