import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { discoveryCalls } from './discovery';
import { INTRO_EVENTS, introCalls, introKey, useRefetchOnFocus } from './intros';
import { realtime } from './realtime/realtime';

/**
 * P-1045 (TRX-821; `api-coordinator`, 25 Dec 2026): following a link never opens an intro, only
 * a tap does. Opening marks the member present and can start the one-shot minute, so the session
 * is read only for an intro the member opened in this app: D5's "Open intro" arms it
 * (`armIntro`), or D6's own Start (`start`). A link that lands on D6 or MF3 waits for that tap.
 * Kept in memory only, so no link can arm it.
 */
const armed = new Set<string>();
export const armIntro = (matchId: string) => {
  armed.add(matchId);
};
/** Whether this launch's member opened the intro (D6 reads it without asking again). */
export const isIntroArmed = (matchId: string) => armed.has(matchId);
/** Sign-out: the next member has opened none. */
export const clearArmedIntros = () => {
  armed.clear();
};

/**
 * D6 and MF3 read the match (`GET /v1/matches/{id}`: the other member and the session's id) and
 * then the session (`POST /v1/intros/{id}/open`, safe to repeat). The session is read again on
 * focus, on resume (the query client's `watchAppFocus`) and on any of the session's socket
 * events (P-0812, GAP-MOD08-59).
 */
export const useIntroSession = (matchId: string) => {
  const match = useQuery({
    queryKey: ['discovery', 'match', matchId],
    queryFn: () => discoveryCalls.match(matchId),
  });
  const sessionId = match.data?.intro_session_id ?? null;
  const [opened, setOpened] = useState(() => armed.has(matchId));
  const session = useQuery({
    queryKey: introKey(sessionId ?? ''),
    queryFn: () => introCalls.open(sessionId!),
    enabled: sessionId !== null && opened,
  });
  /** The member's tap: the intro opens now. */
  const start = useCallback(() => {
    armIntro(matchId);
    setOpened(true);
  }, [matchId]);
  // A manual refetch runs even while the query is disabled: never before the member's tap.
  const sessionRefetch = session.refetch;
  const refetch = useCallback(
    () => (opened ? sessionRefetch() : Promise.resolve(undefined)),
    [opened, sessionRefetch],
  );

  useEffect(() => {
    if (!sessionId) return;
    const bus = realtime().bus;
    const offs = INTRO_EVENTS.map((type) =>
      bus.on(type, (data) => {
        if ((data as { intro_session_id?: unknown } | null)?.intro_session_id === sessionId) {
          void refetch();
        }
      }),
    );
    return () => offs.forEach((off) => off());
  }, [sessionId, refetch]);

  useRefetchOnFocus(refetch);
  return { match, session, sessionId, needsTap: !opened, start };
};
