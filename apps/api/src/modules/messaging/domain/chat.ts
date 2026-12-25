// The chat reads (MOD-08-API-05, P-0449; rules 12 and 24; TRX-255).

/** One page of the chat list, a search, the shared media (not in a source: TRX-255). */
export const CHAT_PAGE_SIZE = 20;
/** One page of a thread. */
export const THREAD_PAGE_SIZE = 30;
/**
 * P-1007 (TRX-783): both page sizes are admin-managed, held to 1..100 (the pages have no client
 * limit and no contract cap); the constants are the fallbacks.
 */
export const CHAT_PAGE_SETTINGS = {
  'chat.page_size': { fallback: CHAT_PAGE_SIZE, min: 1, max: 100 },
  'chat.thread_page_size': { fallback: THREAD_PAGE_SIZE, min: 1, max: 100 },
} as const;
/** A search hit's preview, as `conversations.last_message_preview` (≤ 120). */
export const SEARCH_PREVIEW_MAX = 120;

/** `q` as a LIKE pattern that matches it anywhere, its wildcards and escape taken literally. */
export const containsPattern = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The first `max` characters (code points) of a body, for a preview. */
export const previewOf = (body: string | null, max = SEARCH_PREVIEW_MAX): string | null =>
  body === null ? null : Array.from(body).slice(0, max).join('');

/**
 * Rule 12: the other member's read position is shown only to a viewer with `chat.read_receipts`
 * (Gold), never in a message request, and only when the other member sends receipts (decided in
 * the database: `read_watermark()` returns no row otherwise). Never in a closed conversation
 * either: a closed chat shows nobody's read position, so a close by block (where the database
 * withholds it) reads the same as a close by unmatch (P-0453).
 */
export const watermarkAsked = (viewerHasReceipts: boolean, state: string): boolean =>
  viewerHasReceipts && state !== 'request' && state !== 'closed';
