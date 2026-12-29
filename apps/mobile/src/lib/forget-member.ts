import type { QueryClient } from '@tanstack/react-query';
import { clearImageCaches } from './image-cache';

const mentions = (value: unknown, ids: readonly string[]) => {
  if (value === undefined) return false;
  const text = JSON.stringify(value) ?? '';
  return ids.some((id) => text.includes(id));
};

/**
 * A block (H4, H3's also-block) or a conversation closed under the member (P-1044, TRX-820;
 * MOD-09 rule 9: "both people disappear … and the chat is removed"): nothing of the other member
 * may stay on the device. `ids` are theirs: the member's id and, when known, the conversation's.
 *
 * - Every cached read keyed by them (their profile, the thread, the match, the intro) is removed.
 * - Every other read that holds them (the chat list, likes, the deck) is reset, not just marked
 *   stale: a refetch the server refuses can no longer leave the old answer showing.
 * - The image caches are emptied: their photos were fetched with the rest.
 */
export const forgetMember = (queryClient: QueryClient, ids: readonly (string | null)[]) => {
  const wanted = ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (wanted.length === 0) return;
  queryClient.removeQueries({ predicate: (query) => mentions(query.queryKey, wanted) });
  void queryClient.resetQueries({ predicate: (query) => mentions(query.state.data, wanted) });
  void clearImageCaches();
};
