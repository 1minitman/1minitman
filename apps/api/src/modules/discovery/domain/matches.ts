// Fresh matches (MOD-08-API-02, P-0447, TRX-260): the D8 fresh row and ES3. A page is the newest
// matches first; its cursor is the last match's (created_at, id), so a match made while the member
// pages never shifts the next page.

/** Matches a page holds. */
export const FRESH_PAGE_SIZE = 20;
/** The entitlement the list needs (MOD-08 §4.1; 403 with the Black Badge upsell otherwise). */
export const INTRO_ENTITLEMENT = 'intro.one_minute';

export interface MatchCursor {
  createdAt: string;
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const encodeMatchCursor = (cursor: MatchCursor): string =>
  Buffer.from(`m:${cursor.createdAt}|${cursor.id}`).toString('base64url');

/** The position in a cursor, or null when it is not one of ours. */
export const decodeMatchCursor = (cursor: string): MatchCursor | null => {
  const match = /^m:([^|]+)\|(.+)$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (!match) return null;
  const [, createdAt, id] = match;
  if (!UUID.test(id!) || Number.isNaN(Date.parse(createdAt!))) return null;
  return { createdAt: new Date(createdAt!).toISOString(), id: id! };
};
