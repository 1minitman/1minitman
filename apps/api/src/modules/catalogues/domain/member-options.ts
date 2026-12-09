import {
  MEMBER_OPTION_TYPES,
  OPTION_SET_TYPE_PREFIX,
  type MemberOptionType,
} from '@1minitman/contracts';

/**
 * `GET /v1/options/{type}` (MOD-02-API-07; GAP-MOD02-16 decisions 2–5, TRX-130): which
 * catalogue a type names, its fixed order, what `q` searches, and the cursor. The catalogues are
 * small (the largest, `options`, has about a hundred rows), so a page is cut from the ordered,
 * filtered list; the cursor holds the sort values of the last row served, so a row added or
 * deactivated between pages shifts nothing already seen.
 */

export type OptionTarget = { kind: MemberOptionType } | { kind: 'option-set'; setKey: string };

const SET_KEY = /^[a-z0-9_]{1,40}$/;

/** The catalogue a `type` names, or null (404). */
export const parseOptionType = (type: string): OptionTarget | null => {
  if ((MEMBER_OPTION_TYPES as readonly string[]).includes(type)) {
    return { kind: type as MemberOptionType };
  }
  if (type.startsWith(OPTION_SET_TYPE_PREFIX)) {
    const setKey = type.slice(OPTION_SET_TYPE_PREFIX.length);
    return SET_KEY.test(setKey) ? { kind: 'option-set', setKey } : null;
  }
  return null;
};

type Row = Record<string, unknown>;
/** One part of the order: a column and its direction; text compares A–Z, case and accents aside. */
type SortPart = { column: string; direction: 'asc' | 'desc' };

/** The fixed order of each catalogue, ending with its unique key (decision 4). */
export const OPTION_SORTS: Record<OptionTarget['kind'], readonly SortPart[]> = {
  languages: [
    { column: 'popularity', direction: 'desc' },
    { column: 'code', direction: 'asc' },
  ],
  industries: [
    { column: 'slug', direction: 'asc' },
    { column: 'id', direction: 'asc' },
  ],
  'vibe-tags': [
    { column: 'slug', direction: 'asc' },
    { column: 'id', direction: 'asc' },
  ],
  cities: [
    { column: 'name', direction: 'asc' },
    { column: 'id', direction: 'asc' },
  ],
  'report-reasons': [
    { column: 'sort', direction: 'asc' },
    { column: 'key', direction: 'asc' },
  ],
  // `message_effects` has no sort column: by key.
  'message-effects': [{ column: 'key', direction: 'asc' }],
  'option-set': [
    { column: 'sort', direction: 'asc' },
    { column: 'key', direction: 'asc' },
  ],
};

/** The untranslated fields `q` matches (decision 3); labels are keys, filtered by clients. */
export const SEARCH_FIELDS: Record<OptionTarget['kind'], readonly string[]> = {
  languages: ['code', 'native_name', 'aliases'],
  industries: ['slug', 'aliases'],
  'vibe-tags': ['slug', 'aliases'],
  cities: ['name', 'ascii_name'],
  'report-reasons': ['key'],
  'message-effects': ['key'],
  'option-set': ['key'],
};

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const compareValues = (a: unknown, b: unknown): number => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const byText = collator.compare(String(a), String(b));
  // Equal under the collation but different text: order by code point, so the order is total.
  return byText !== 0 ? byText : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

const sortValues = (sort: readonly SortPart[], row: Row): unknown[] =>
  sort.map((part) => row[part.column]);

const compareKeys = (sort: readonly SortPart[], a: unknown[], b: unknown[]): number => {
  for (const [i, part] of sort.entries()) {
    const order = compareValues(a[i], b[i]);
    if (order !== 0) return part.direction === 'asc' ? order : -order;
  }
  return 0;
};

/** True when `q` appears in one of the row's search fields, case and accents aside. */
export const matchesQuery = (fields: readonly string[], row: Row, q: string): boolean => {
  const needle = fold(q.trim());
  return fields.some((field) => {
    const value = row[field];
    const texts = Array.isArray(value) ? value : [value];
    return texts.some((text) => typeof text === 'string' && fold(text).includes(needle));
  });
};

export class BadCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadCursorError';
  }
}

const encodeCursor = (type: string, key: unknown[]): string =>
  Buffer.from(JSON.stringify({ t: type, k: key })).toString('base64url');

const decodeCursor = (type: string, sort: readonly SortPart[], cursor: string): unknown[] => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      k?: unknown;
    };
    const valid =
      parsed.t === type &&
      Array.isArray(parsed.k) &&
      parsed.k.length === sort.length &&
      parsed.k.every((v) => typeof v === 'string' || typeof v === 'number');
    if (valid) return parsed.k as unknown[];
  } catch {
    // Not base64url JSON: refused below.
  }
  throw new BadCursorError();
};

export interface OptionPage<T> {
  items: T[];
  next_cursor: string | null;
  prev_cursor: null;
  has_more: boolean;
}

/**
 * One page of `rows` (already the active rows of the catalogue): filtered by `q`, in the fixed
 * order, starting after the cursor. Forward paging only: `prev_cursor` is always null.
 */
export const pageOptions = <T>(
  type: string,
  target: OptionTarget,
  rows: readonly Row[],
  query: { limit: number; cursor?: string | undefined; q?: string | undefined },
  toItem: (row: Row) => T,
): OptionPage<T> => {
  const sort = OPTION_SORTS[target.kind];
  const after = query.cursor === undefined ? null : decodeCursor(type, sort, query.cursor);
  const ordered = rows
    .filter(
      (row) => query.q === undefined || matchesQuery(SEARCH_FIELDS[target.kind], row, query.q),
    )
    .map((row) => ({ row, key: sortValues(sort, row) }))
    .sort((a, b) => compareKeys(sort, a.key, b.key))
    .filter((entry) => after === null || compareKeys(sort, entry.key, after) > 0);
  const page = ordered.slice(0, query.limit);
  const hasMore = ordered.length > query.limit;
  const last = page.at(-1);
  return {
    items: page.map((entry) => toItem(entry.row)),
    next_cursor: hasMore && last ? encodeCursor(type, last.key) : null,
    prev_cursor: null,
    has_more: hasMore,
  };
};
