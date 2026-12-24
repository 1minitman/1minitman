import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { discoveryCalls } from './discovery';
import { INTRO_EVENTS, introCalls, introKey, useRefetchOnFocus } from './intros';
import { realtime } from './realtime/realtime';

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
  const session = useQuery({
    queryKey: introKey(sessionId ?? ''),
    queryFn: () => introCalls.open(sessionId!),
    enabled: sessionId !== null,
  });
  const { refetch } = session;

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
  return { match, session, sessionId };
};
