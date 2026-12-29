import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * How fresh each family of reads is kept (P-1102, TRX-876; survey P-1097 items 4a and 4b).
 *
 * - `live`: what the socket keeps fresh (chats and threads, requests, groups, likes, intros, the
 *   support chat, `/me` and its counts, entitlements, account status). Events invalidate it as
 *   they arrive, and after a gap in the socket (a resume, a reconnect) one `resync` refetches it.
 *   It is not refetched on focus as well, which made two rounds of every read on each unlock.
 * - `own`: changed only by the member's own edits, which invalidate it.
 * - `reference`: option lists, prompts, help and legal texts.
 * - `config` and `billing`: a minute; config is also polled while in front.
 * - `deck`: the cards on offer; never refetched on focus or resync, so an unlock does not reshuffle
 *   the deck under the member's thumb.
 * - `other`: everything else.
 */
export type QueryFamily = 'live' | 'own' | 'reference' | 'config' | 'billing' | 'deck' | 'other';

export const FRESH_FOR_MS: Readonly<Record<QueryFamily, number>> = {
  live: 30_000,
  own: 5 * 60_000,
  reference: 10 * 60_000,
  config: 60_000,
  billing: 60_000,
  deck: 5 * 60_000,
  other: 30_000,
};

/** The first key segments of the socket's reads (`chat` is a thread, `chats` the lists). */
const LIVE_ROOTS: ReadonlySet<unknown> = new Set([
  'chats',
  'chat',
  'requests',
  'groups',
  'likes',
  'intro',
  'support',
]);
/** `['me', x]` reads the socket keeps fresh (`entitlements.changed`, `account.restricted`). */
const LIVE_ME: ReadonlySet<unknown> = new Set(['entitlements', 'account-status']);
/** `['me', x]` reads only the member's own edits change. */
const OWN_ME: ReadonlySet<unknown> = new Set([
  'settings',
  'preferences',
  'answers',
  'prompts',
  'email',
  'blocked',
  'hidden',
  'sign-in-methods',
  'preference-sets',
  'profile-sets',
]);
const REFERENCE_ROOTS: ReadonlySet<unknown> = new Set(['options', 'prompts', 'help', 'legal']);

export const familyOf = (key: QueryKey): QueryFamily => {
  const [root, second] = key;
  if (root === 'me') {
    if (key.length === 1 || LIVE_ME.has(second)) return 'live';
    return OWN_ME.has(second) ? 'own' : 'other';
  }
  if (LIVE_ROOTS.has(root)) return 'live';
  if (root === 'discovery' && second === 'deck') return 'deck';
  if (REFERENCE_ROOTS.has(root)) return 'reference';
  if (root === 'config') return 'config';
  if (root === 'billing') return 'billing';
  return 'other';
};

/** The query client's default `staleTime`: by family. A screen's own `staleTime` still wins. */
export const freshFor = (query: Query): number => FRESH_FOR_MS[familyOf(query.queryKey)];

/** Focus refetches what nothing else keeps fresh: not the socket's reads, and not the deck. */
export const refetchOnFocus = (query: Query): boolean => {
  const family = familyOf(query.queryKey);
  return family !== 'live' && family !== 'deck';
};

/** After a gap in the socket: the socket's reads once, the mounted ones now (not everything). */
export const resyncLive = (client: QueryClient) =>
  client.invalidateQueries({ predicate: (query) => familyOf(query.queryKey) === 'live' });

/**
 * A mid-session 403 `suspended` or 409 `deletion_state` (P-1012, X4) changes the account at once:
 * its status and entitlements are refetched now, however fresh they were.
 */
export const refreshStanding = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: ['me', 'account-status'] }),
    client.invalidateQueries({ queryKey: ['me', 'entitlements'] }),
  ]);
