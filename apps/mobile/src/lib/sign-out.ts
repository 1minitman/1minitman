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
 * The refresh token goes first, so a failure part-way never leaves a usable credential behind.
 */
export const clearLocalData = async (queryClient: QueryClient): Promise<void> => {
  await secureStore.clearForSignOut();
  useSessionStore.getState().clear();
  queryClient.clear();
  kv.clearForSignOut([]);
  usePreferencesStore.getState().reset();
};
