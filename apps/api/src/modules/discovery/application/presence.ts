import type { EntitlementResolver } from '@1minitman/entitlements';
import { effectivePresence, INVISIBLE_ENTITLEMENT, type Presence } from '../domain/status';

// Live presence (P-0437, MOD-07-API-followup-presence-heartbeat-writer; TRX-238). The socket
// heartbeat keeps `presence:{user_id}` alive for 120 s [DD §14] with the member's effective D2
// presence; an effectively invisible member has no key at all, so no reader can show them.
// P-1030 (TRX-806): a member whose D17 "Show active status" (`user_settings.show_active_status`)
// is off is treated as Invisible whatever their plan: no key, so every reader honours it.

/** The live key's lifetime, the socket TTL [DD §14]. */
export const PRESENCE_TTL_SECONDS = 120;

/** The read-through copy of `profiles.presence_pref`: a missed writer heals within a day. */
export const PRESENCE_PREF_TTL_SECONDS = 86_400;

/** The presence readers count as "active now" (TRX-238): online only, never away or dnd. */
export const isActiveNow = (live: Presence | null): boolean => live === 'online';

/** The saved choice of a member whose `show_active_status` is off: shown to no one (P-1030). */
export const HIDDEN = 'hidden' as const;
/** What the preference copy holds: `profiles.presence_pref`, or HIDDEN. */
export type SavedPreference = Presence | typeof HIDDEN;

export interface LivePresenceStore {
  /** SET the live key for 120 s; with `onlyIfLive`, only when one exists (no socket, no key). */
  put(userId: string, presence: Presence, onlyIfLive: boolean): Promise<void>;
  drop(userId: string): Promise<void>;
  /** The read-through copy of the saved preference, or null on a miss. */
  cachedPreference(userId: string): Promise<SavedPreference | null>;
  cachePreference(userId: string, preference: SavedPreference): Promise<void>;
  /** Removes the copy: the next read goes to the database. */
  forgetPreference(userId: string): Promise<void>;
}

export interface PreferenceSource {
  /**
   * HIDDEN when the member's `user_settings.show_active_status` is off; else
   * `profiles.presence_pref`, or null when the member has no profile yet.
   */
  presencePreference(userId: string): Promise<SavedPreference | null>;
}

export interface PresenceWriter {
  /** The gateway's `onHeartbeat`: refresh, or remove, the member's live key. */
  heartbeat(userId: string): Promise<void>;
  /**
   * After `PUT /v1/me/status` commits: the cached preference is replaced, and the live key at
   * once: dropped when effectively invisible, else rewritten only if the member is connected.
   */
  saved(userId: string, presence: Presence): Promise<void>;
  /**
   * After `PUT /v1/me/settings` commits a changed `show_active_status` (P-1030): the cached copy
   * is cleared, and the live key at once: dropped when turned off; when turned on, written again
   * from the saved presence (the member is using the app right now).
   */
  activeStatusSaved(userId: string, shown: boolean): Promise<void>;
}

export const createPresenceWriter = (deps: {
  live: LivePresenceStore;
  preferences: PreferenceSource;
  entitlements: EntitlementResolver;
}): PresenceWriter => {
  const canBeInvisible = async (userId: string) =>
    (await deps.entitlements.resolve(userId))?.entitlements[INVISIBLE_ENTITLEMENT] === true;

  const preference = async (userId: string): Promise<SavedPreference | null> => {
    const cached = await deps.live.cachedPreference(userId);
    if (cached) return cached;
    const stored = await deps.preferences.presencePreference(userId);
    if (stored) await deps.live.cachePreference(userId, stored);
    return stored;
  };

  const apply = async (userId: string, saved: SavedPreference, onlyIfLive: boolean) => {
    // Show active status off: as Invisible, with or without the entitlement (P-1030).
    if (saved === HIDDEN) return deps.live.drop(userId);
    const effective = effectivePresence(saved, await canBeInvisible(userId));
    if (effective === 'invisible') await deps.live.drop(userId);
    else await deps.live.put(userId, effective, onlyIfLive);
  };

  return {
    async heartbeat(userId) {
      // No profile yet (still in onboarding): online, the column's default.
      await apply(userId, (await preference(userId)) ?? 'online', false);
    },
    async saved(userId, presence) {
      // A member who hides their active status stays hidden whatever status they choose.
      const current =
        (await deps.live.cachedPreference(userId)) ??
        (await deps.preferences.presencePreference(userId));
      if (current === HIDDEN) return deps.live.drop(userId);
      await deps.live.cachePreference(userId, presence);
      await apply(userId, presence, true);
    },
    async activeStatusSaved(userId, shown) {
      await deps.live.forgetPreference(userId);
      if (!shown) return deps.live.drop(userId);
      await apply(userId, (await preference(userId)) ?? 'online', false);
    },
  };
};
