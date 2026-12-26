import type { MeUnreadSchema } from '@1minitman/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { z } from 'zod';
import { realtime } from './realtime/realtime';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from './settings';

/**
 * The tab badges (MOD-08-MOB-01, P-0945; TRX-035, P-0882): `GET /v1/me`'s `unread`, each count as
 * the list it opens counts it. Likes shows `likes`; Chats shows `chats` plus `requests` (H7's
 * pending Direct Specs are reached from D8, coordinator, 24 Dec 2026), so nothing waiting is out of
 * sight from the tab bar. Groups has no count (GAP-MOD00-98) and D16's `activity` no tab yet, so
 * neither shows. `/me` is read again on the socket events that change these counts; received likes
 * have no event (GAP-MOD07-22), so the Likes badge also follows the app and the tabs coming back
 * into view.
 */

export type MeUnread = z.infer<typeof MeUnreadSchema>;

/** The most a badge spells out; above it, "99+". */
export const BADGE_MAX = 99;

/** What a badge shows: nothing at zero, the number up to 99, then "99+". */
export const badgeText = (count: number | null | undefined): string | undefined => {
  if (!count || count <= 0) return undefined;
  return count > BADGE_MAX ? `${BADGE_MAX}+` : String(count);
};

/** The Chats tab's count: unread conversations and pending Direct Specs. */
export const chatsCount = (unread: MeUnread | undefined) =>
  unread ? unread.chats + unread.requests : 0;

/** The socket events after which the counts are read again. */
export const BADGE_EVENTS = [
  'message.new',
  'message.deleted',
  'read.updated',
  'conversation.closed',
  'request.new',
  'request.updated',
  'match.created',
  'maybe.created',
  'intro.decided',
] as const;

/** `/v1/me`'s counts, kept fresh by the socket while the tabs are mounted. */
export const useUnread = (): MeUnread | undefined => {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  useEffect(() => {
    const bus = realtime().bus;
    const offs = BADGE_EVENTS.map((event) =>
      // P-1102: `/v1/me` itself, not every `['me', …]` read under it.
      bus.on(event, () => void queryClient.invalidateQueries({ queryKey: ME_KEY, exact: true })),
    );
    return () => offs.forEach((off) => off());
  }, [queryClient]);
  return me.data?.unread;
};
