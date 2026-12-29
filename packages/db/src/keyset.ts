import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/*
 * Keyset pagination [TR §8.1], [ADM §1.4]: a page starts after (or before) the `(sort key, id)`
 * of a row, never at an OFFSET (MOD-00 plan rule 7). The id breaks ties, so rows that share a
 * sort key are neither skipped nor repeated. The API turns a position into an opaque cursor
 * (`apps/api/src/platform/pagination`); this file only builds the SQL and reads the page back.
 *
 * Requirements on a sort: the column is NOT NULL, and an index leads with `(column, id)` (sort
 * only on indexed columns, MOD-00 plan behaviour 9). The id is the primary key: a uuid, or a
 * bigint identity (`admin_login_attempts`), which a cursor carries as decimal text because a
 * JavaScript number is exact only up to 2^53 (GAP-MOD01-19 c).
 *
 * A sort marked `nulls: 'last'` (P-1207, GAP-MOD05-16) may be NULL: its NULL rows come after every
 * other row in either direction, ordered among themselves by the id, and a position on one of them
 * carries a `null` key. No other sort accepts a null key.
 *
 * A sort with a `lead` (P-1211, GAP-MOD04-26) orders by an integer key first, in its own
 * direction, then by the column and the id in the sort's direction: the case queue order
 * `priority DESC, sla_due_at ASC, id ASC`. Its cursor key is the two keys as one text,
 * `<lead>,<key>`; the page condition spells the mixed directions out (`lead` past the cursor's, or
 * equal and `(column, id)` past). A lead sort is never nullable. Sorts without `lead` build the
 * same SQL and cursors as before.
 */

/** How a sort key is carried as text in a cursor and cast back in SQL. */
export type KeysetKind = 'timestamp' | 'text' | 'citext' | 'integer' | 'numeric' | 'uuid';

/** The type of the primary key that breaks ties. */
export type KeysetIdKind = 'uuid' | 'bigint';

/** A NOT NULL integer key read before a sort's column (`priority`), in its own direction. */
export interface KeysetLead {
  column: AnyPgColumn | SQL;
  kind: 'integer';
  direction: 'asc' | 'desc';
}

export interface KeysetSort {
  /** A column, or an expression over one (`lower(nickname)`). */
  column: AnyPgColumn | SQL;
  kind: KeysetKind;
  direction: 'asc' | 'desc';
  /** The key may be NULL; NULL rows come last in both directions. Absent: the key is NOT NULL. */
  nulls?: 'last';
  /** A key ordered before `column` (P-1211). Not with `nulls`. */
  lead?: KeysetLead;
}

/**
 * Where a page starts: after the row (`next`) or before it (`prev`). `key` is `null` only on a
 * row of a `nulls: 'last'` sort whose key is NULL.
 */
export interface KeysetPosition<K extends string | null = string> {
  key: K;
  id: string;
  toward: 'next' | 'prev';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT8_MAX = 9223372036854775807n;
const INTEGER = /^-?\d{1,19}$/;
/** A bigint id as PostgreSQL prints it: no sign, no leading zero, so one id has one spelling. */
const BIGINT_ID = /^(0|[1-9]\d{0,18})$/;
const NUMERIC = /^-?\d{1,100}(\.\d{1,100})?$/;
/** Longest text sort key a cursor carries; keeps a cursor short enough for a URL. */
export const KEYSET_TEXT_KEY_MAX = 256;

/**
 * Range of a timestamp key, in microseconds since the Unix epoch. The low end is PostgreSQL's
 * earliest `timestamptz` (4714-11-24 00:00 UTC BC); the high end, 2^59 - 1 (the year 20237), is
 * where the cast in `keyValue` stops being exact (it multiplies an interval by a float8). A key
 * outside it would make the cast fail (a 500) or name the wrong microsecond, so it is refused.
 */
export const KEYSET_TIMESTAMP_MIN = -210866803200000000n;
export const KEYSET_TIMESTAMP_MAX = 2n ** 59n - 1n;

const inRange = (value: string, min: bigint, max: bigint) => {
  if (!INTEGER.test(value)) return false;
  const n = BigInt(value);
  return n <= max && n >= min;
};

/**
 * True when `key` is a well-formed sort key of `kind`, so casting it in SQL cannot fail. A cursor
 * is client input: the API checks every key with this before it reaches a query.
 */
export const isKeysetKey = (kind: KeysetKind, key: unknown): key is string => {
  if (typeof key !== 'string') return false;
  switch (kind) {
    case 'timestamp':
      return inRange(key, KEYSET_TIMESTAMP_MIN, KEYSET_TIMESTAMP_MAX);
    case 'integer':
      return inRange(key, -INT8_MAX - 1n, INT8_MAX);
    case 'numeric':
      return NUMERIC.test(key);
    case 'uuid':
      return UUID.test(key);
    case 'text':
    case 'citext':
      return key.length <= KEYSET_TEXT_KEY_MAX && !key.includes('\u0000');
  }
};

export const isKeysetId = (id: unknown, kind: KeysetIdKind = 'uuid'): id is string => {
  if (typeof id !== 'string') return false;
  if (kind === 'uuid') return UUID.test(id);
  return BIGINT_ID.test(id) && BigInt(id) <= INT8_MAX;
};

/** Separates the lead key from the column's key in the cursor key of a `lead` sort. */
const LEAD_SEPARATOR = ',';

/**
 * The two keys of a `lead` sort's cursor key, `<lead>,<key>`, when both are well formed; else
 * undefined. The lead is an integer, so the first comma is the separator.
 */
export const splitKeysetLeadKey = (
  lead: KeysetLead['kind'],
  kind: KeysetKind,
  key: unknown,
): [string, string] | undefined => {
  if (typeof key !== 'string') return undefined;
  const at = key.indexOf(LEAD_SEPARATOR);
  if (at < 0) return undefined;
  const parts: [string, string] = [key.slice(0, at), key.slice(at + 1)];
  return isKeysetKey(lead, parts[0]) && isKeysetKey(kind, parts[1]) ? parts : undefined;
};

const columnKey = (column: AnyPgColumn | SQL, kind: KeysetKind): SQL<string> =>
  kind === 'timestamp'
    ? sql<string>`((extract(epoch from ${column}) * 1000000)::bigint)::text`
    : sql<string>`(${column})::text`;

/**
 * The sort key of a row as text, to select next to the row (as `cursor_key`). A timestamp is
 * carried as whole microseconds since the epoch: a JavaScript Date keeps only milliseconds,
 * and a cursor rounded to the millisecond would skip or repeat rows. A `lead` sort's key is the
 * lead's and the column's, joined by a comma.
 */
export const keysetKey = (sort: KeysetSort): SQL<string> =>
  sort.lead
    ? sql<string>`${columnKey(sort.lead.column, sort.lead.kind)} || ',' || ${columnKey(sort.column, sort.kind)}`
    : columnKey(sort.column, sort.kind);

/**
 * True when `key` may start a page of `sort`: a well-formed key, or null on a nullable sort; on a
 * `lead` sort, a well-formed `<lead>,<key>`.
 */
export const isKeysetSortKey = (sort: KeysetSort, key: unknown): key is string | null => {
  if (sort.lead) return splitKeysetLeadKey(sort.lead.kind, sort.kind, key) !== undefined;
  return key === null ? sort.nulls === 'last' : isKeysetKey(sort.kind, key);
};

const keyValue = (kind: KeysetKind, key: string): SQL => {
  switch (kind) {
    case 'timestamp':
      // Whole seconds and the remaining microseconds apart: one product of the full key would be
      // rounded by the float8 multiply once it passes 2^53 microseconds (the year 2255).
      return sql`(timestamptz 'epoch' + (${key}::bigint / 1000000) * interval '1 second' + (${key}::bigint % 1000000) * interval '1 microsecond')`;
    case 'text':
      return sql`${key}::text`;
    case 'citext':
      return sql`${key}::citext`;
    case 'integer':
      return sql`${key}::bigint`;
    case 'numeric':
      return sql`${key}::numeric`;
    case 'uuid':
      return sql`${key}::uuid`;
  }
};

export interface KeysetPlan {
  /** The page condition, to AND with the list's own filters; undefined on the first page. */
  where: SQL | undefined;
  /** ORDER BY for the query, in the order rows are read. */
  orderBy: SQL[];
  /** LIMIT for the query: one more row than the page, to learn whether more follow. */
  fetch: number;
  /** Select this as `cursor_key` next to every row. */
  key: SQL<string>;
}

/**
 * Builds the query parts for one page. Keys in `position` must have passed `isKeysetKey` and
 * `isKeysetId`; anything else is refused here too, so a bad key never reaches a cast.
 */
export const keysetPlan = (args: {
  sort: KeysetSort;
  id: AnyPgColumn;
  /** The type of `id`; a uuid when not given. */
  idKind?: KeysetIdKind;
  limit: number;
  position?: KeysetPosition<string | null>;
}): KeysetPlan => {
  const { sort, id, idKind = 'uuid', limit, position } = args;
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError('limit must be a positive integer');
  if (sort.lead && sort.nulls) throw new RangeError('a sort with a lead key is never nullable');
  // Reading backwards (`prev`) walks the index in the opposite direction; keysetPage restores the order.
  const backwards = position?.toward === 'prev';
  const ascending = (sort.direction === 'asc') !== backwards;
  const dir = ascending ? sql`asc` : sql`desc`;
  const leadAscending = sort.lead !== undefined && (sort.lead.direction === 'asc') !== backwards;
  let where: SQL | undefined;
  if (position) {
    if (!isKeysetSortKey(sort, position.key) || !isKeysetId(position.id, idKind)) {
      throw new RangeError('keyset position is not well formed');
    }
    const op = ascending ? sql`>` : sql`<`;
    const idValue = idKind === 'uuid' ? sql`${position.id}::uuid` : sql`${position.id}::bigint`;
    if (sort.lead) {
      // `lead` past the cursor's in its own direction, or equal and `(column, id)` past.
      const [leadKey, key] = splitKeysetLeadKey(sort.lead.kind, sort.kind, position.key)!;
      const leadOp = leadAscending ? sql`>` : sql`<`;
      const leadValue = keyValue(sort.lead.kind, leadKey);
      where = sql`(${sort.lead.column} ${leadOp} ${leadValue} OR (${sort.lead.column} = ${leadValue} AND (${sort.column}, ${id}) ${op} (${keyValue(sort.kind, key)}, ${idValue})))`;
    } else if (sort.nulls !== 'last') {
      where = sql`(${sort.column}, ${id}) ${op} (${keyValue(sort.kind, position.key!)}, ${idValue})`;
    } else if (position.key === null) {
      // From a NULL row: forwards, only the NULL rows after it; backwards, every keyed row and
      // the NULL rows before it.
      where = backwards
        ? sql`(${sort.column} IS NOT NULL OR ${id} ${op} ${idValue})`
        : sql`(${sort.column} IS NULL AND ${id} ${op} ${idValue})`;
    } else {
      // From a keyed row: forwards, the keyed rows after it and then every NULL row; backwards,
      // only keyed rows (a row comparison with a NULL key is never true).
      const after = sql`(${sort.column}, ${id}) ${op} (${keyValue(sort.kind, position.key)}, ${idValue})`;
      where = backwards
        ? sql`(${sort.column} IS NOT NULL AND ${after})`
        : sql`(${sort.column} IS NULL OR ${after})`;
    }
  }
  // NULL rows are last in list order, so first when the list is read backwards.
  const nulls = sort.nulls !== 'last' ? sql`` : backwards ? sql` nulls first` : sql` nulls last`;
  const lead = sort.lead ? [sql`${sort.lead.column} ${leadAscending ? sql`asc` : sql`desc`}`] : [];
  return {
    where,
    orderBy: [...lead, sql`${sort.column} ${dir}${nulls}`, sql`${id} ${dir}`],
    fetch: limit + 1,
    key: keysetKey(sort),
  };
};

export interface KeysetPageResult<R, K extends string | null = string> {
  /** At most `limit` rows, in the list's sort order. */
  rows: R[];
  next: KeysetPosition<K> | null;
  prev: KeysetPosition<K> | null;
  hasMore: boolean;
}

/**
 * Reads back the rows of a `keysetPlan` query (at most `limit + 1`, in read order). `next` is set
 * when rows follow the page and `prev` when rows precede it; `hasMore` equals `next !== null`.
 */
export const keysetPage = <R extends { cursor_key: string | null }>(
  fetched: readonly R[],
  args: {
    limit: number;
    position?: KeysetPosition<string | null>;
    idOf: (row: R) => string;
  },
): KeysetPageResult<R, R['cursor_key']> => {
  const { limit, position, idOf } = args;
  const extra = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  if (position?.toward === 'prev') rows.reverse();
  const first = rows[0];
  const last = rows.at(-1);
  const at = (
    row: R | undefined,
    toward: KeysetPosition['toward'],
  ): KeysetPosition<R['cursor_key']> | null =>
    row ? { key: row.cursor_key, id: idOf(row), toward } : null;

  let next: KeysetPosition<R['cursor_key']> | null;
  let prev: KeysetPosition<R['cursor_key']> | null;
  if (!position) {
    next = extra ? at(last, 'next') : null;
    prev = null;
  } else if (position.toward === 'next') {
    next = extra ? at(last, 'next') : null;
    prev = at(first, 'prev');
  } else {
    next = at(last, 'next');
    prev = extra ? at(first, 'prev') : null;
  }
  return { rows, next, prev, hasMore: next !== null };
};
