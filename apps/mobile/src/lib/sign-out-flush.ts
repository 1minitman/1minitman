import { useNetworkStore } from './network';
import { outbox, type Outbox } from './outbox';

/**
 * P-1184 (TRX-958; P-1127 survey N8): how long sign-out waits for one last send of what is still
 * queued. Short, so signing out never hangs on a poor connection.
 */
export const SIGN_OUT_FLUSH_MS = 5_000;

/**
 * Before the session is revoked, what the member did offline gets one bounded chance to go: a
 * single outbox run, for at most `SIGN_OUT_FLUSH_MS`, and none while the phone is offline. What is
 * still queued after it is deleted with the member's data, and counted for the member then
 * (`clearLocalData`). Returns how many are left.
 */
export const flushBeforeSignOut = async ({
  box = outbox,
  timeoutMs = SIGN_OUT_FLUSH_MS,
  online = () => useNetworkStore.getState().online !== false,
}: { box?: Outbox; timeoutMs?: number; online?: () => boolean } = {}): Promise<number> => {
  if (box.pending().length === 0) return 0;
  if (online()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      box.flush().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }
  return box.pending().length;
};
