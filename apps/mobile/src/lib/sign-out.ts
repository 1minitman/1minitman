import type { QueryClient } from '@tanstack/react-query';
import { useDeckStore } from '@/stores/deck';
import { useMenuStore } from '@/stores/menu';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { OVERLAY_KEYS } from './catalogue';
import { CONFIG_CACHE, resetToPublicConfig } from './config';
import { noteUnsentAtSignOut } from './dropped-writes';
import { outbox } from './outbox';
import { kv } from './storage/kv';
import { useLikesFilterStore } from './likes';
import { clearBlockedHere } from './safety';
import { clearServerOffsets } from './intros';
import { clearArmedIntros } from './use-intro-session';
import { useChatOutboxStore } from './chat-outbox';
import { clearImageCaches } from './image-cache';
import { secureStore } from './storage/secure';
import { useSupportOutboxStore } from './support';

/**
 * The local clean-up of a sign-out (1MM-STD-12 section 3.5): nothing of the previous member may
 * be visible to the next. The server calls (`POST /v1/auth/logout`, removing the push token) and
 * the final outbox flush (`flushBeforeSignOut`, P-1184) are added by the modules that own them;
 * they run before this. What is still in the outbox after that flush is deleted here, and counted
 * for the "N changes weren't sent" notice (P-1184, TRX-958), also when the server ended the
 * session and no flush could run. The count names no member and nothing they wrote, so it stays.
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
  // The outbox first, by name: nothing the previous member queued is sent under the next session.
  // What it still held is never lost in silence (P-1184): the member is told how many.
  step(() => {
    const left = outbox.pending().length;
    outbox.clear();
    if (left > 0) noteUnsentAtSignOut(left);
  });
  // The public configuration and the published copy are not the member's: they stay (P-0714).
  step(() => kv.clearForSignOut([CONFIG_CACHE, ...Object.values(OVERLAY_KEYS)]));
  // The member's own flags (a signed config answer) go; the public answer comes back.
  step(() => resetToPublicConfig());
  step(() => usePreferencesStore.getState().reset());
  // The members D1 skips are this member's: another member must see them (P-0678).
  step(() => useDeckStore.getState().reset());
  // The menu is where sign-out is pressed: it does not stay open over the sign-in screen.
  step(() => useMenuStore.getState().hide());
  // D7F's filter is this member's: the next one starts unfiltered (P-0909).
  step(() => useLikesFilterStore.setState({ filter: null }));
  // Who this member blocked here (P-0981): the next member's D4 closes for none of them.
  step(() => clearBlockedHere());
  // The intros this member opened (P-1045): the next member has opened none.
  step(() => clearArmedIntros());
  // Their sessions' server clock offsets (P-1232).
  step(() => clearServerOffsets());
  // Chat messages the outbox could not send are this member's words (ES6, P-0883).
  step(() => useChatOutboxStore.setState({ dropped: [] }));
  // Messages to support the server refused are this member's words (P-0878).
  step(() => useSupportOutboxStore.setState({ refused: [] }));
  // Every member's photos the device fetched: memory and disk (1MM-STD-12 section 3.5, P-1044).
  await clearImageCaches().catch((thrown: unknown) => failures.push(thrown));

  if (failures.length > 0) throw failures[0];
};
