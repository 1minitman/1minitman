import { useInfiniteQuery } from '@tanstack/react-query';
import { useRealtimePoll } from './realtime/realtime';
import { requestsCalls, requestsKey, type RequestList } from './requests';

/**
 * One requests list (H7's tabs, H8's lookup and D8's entry share it): paged, and polled while the
 * socket is down (P-0810). The socket's request events are handled by the screens.
 */
export const useRequestsList = (list: RequestList) => {
  const poll = useRealtimePoll();
  return useInfiniteQuery({
    queryKey: requestsKey(list),
    queryFn: ({ pageParam }) => requestsCalls.list(list, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.has_more ? last.next_cursor : null),
    refetchInterval: poll,
  });
};
