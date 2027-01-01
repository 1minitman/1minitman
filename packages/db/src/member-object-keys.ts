import { sql, type SQL } from 'drizzle-orm';

// The storage key shape of a member's media (P-1406, TRX-1181; coordinator, 1 Jan 2027). Every
// object of a member's media is keyed under one of these prefixes followed by the member's id:
//   * the upload and its clean original: `u/<user>/<media>`, or `e/<user>/<media>` for evidence
//     (the member API's insert policy on media_assets allows exactly that key, migration 0311;
//     evidence stored before 0311 kept `u/`);
//   * each rendition: `u/<user>/<media>/<name>` (the worker's renditionKey, media-process.ts).
// So the objects of a member still waiting in `media_object_deletions` (0373) are the rows whose
// key starts with one of them: an erasure reports them as pending until the retry deletes them.
// member-object-keys.test.ts pins every writer to this shape.

/** The key prefixes of a member's media, in the order the writers use them. */
export const MEMBER_OBJECT_KEY_PREFIXES = ['u/', 'e/'] as const;

/** The key prefixes of one member's objects: `u/<user>/` and `e/<user>/`. */
export const memberObjectKeyPrefixes = (userId: string): string[] =>
  MEMBER_OBJECT_KEY_PREFIXES.map((prefix) => `${prefix}${userId}/`);

/**
 * True when `key` (a SQL text expression) is a key of the member `userId` (a SQL uuid
 * expression).
 */
export const isMemberObjectKeySql = (key: SQL, userId: SQL): SQL =>
  sql`(${sql.join(
    MEMBER_OBJECT_KEY_PREFIXES.map(
      (prefix) => sql`starts_with(${key}, ${prefix} || ${userId}::text || '/')`,
    ),
    sql` OR `,
  )})`;

/**
 * The count of a member's objects still listed for deletion (`media_object_deletions`), as an
 * integer SQL expression.
 */
export const pendingMemberObjectsSql = (userId: SQL): SQL =>
  sql`(SELECT count(*)::int FROM media_object_deletions d
        WHERE ${isMemberObjectKeySql(sql`d.storage_key`, userId)})`;
