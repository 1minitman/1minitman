import type { QueryClient } from '@tanstack/react-query';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { kv } from './storage/kv';
import { secureStore } from './storage/secure';

/**
 * The local clean-up of a sign-out (1MM-STD-12 section 3.5): nothing of the previous member may
 * be visible to the next. The server calls (`POST /v1/auth/logout`, removing the push token) and
 * the final outbox flush are added by the modules that own them; they run before this.
 *
 * Every step runs even when one fails, so a Keychain error never leaves the previous member's
 * session, cache or preferences behind. The first failure is thrown once all steps have run,
 * so the caller knows the clean-up was not complete.
 */
export const clearLocalData = async (queryClient: QueryClient): Promise<void> => {
  const failures: unknown[] = [];
  const step = (run: () => void) => {
    try {
      run();
    } catch (thrown) {
      failures.push(thrown);
    }
  };

  await secureStore.clearForSignOut().catch((thrown: unknown) => failures.push(thrown));
  step(() => useSessionStore.getState().clear());
  step(() => queryClient.clear());
  step(() => kv.clearForSignOut([]));
  step(() => usePreferencesStore.getState().reset());

  if (failures.length > 0) throw failures[0];
};
