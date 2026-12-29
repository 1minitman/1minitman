import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';

// A list's page cursors belong to one search (P-1238, TRX-1012; coordinator, 29 Dec 2026).
//
// A cursor is only meaningful with the query that returned it. Browser Back and Forward change a
// route's search without remounting the page, so a cursor held in plain `useState` outlived its
// search and was sent with another filter's (or tab's) query. These hooks hold the cursors together
// with the search they were read for, and start again from the first page as soon as that search
// differs by value. The reset happens during render (React's "adjust state when a prop changes"),
// not in an effect, so no render, and no request, ever pairs a stale cursor with the new search.

/**
 * A stable text for a search: object keys sorted, `undefined` dropped (as a URL drops it), so a
 * search rebuilt as a new object, or with its keys in another order, gives the same text.
 */
export const searchKey = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  ) ?? '';

/** `useState(initial)`, put back to `initial` whenever `key` differs by value from the last one. */
const useKeyedState = <T>(key: unknown, initial: T): [T, Dispatch<SetStateAction<T>>] => {
  const text = searchKey(key);
  const [held, setHeld] = useState({ key: text, value: initial });
  let current = held;
  if (held.key !== text) {
    current = { key: text, value: initial };
    setHeld(current);
  }
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) =>
      setHeld((prior) => ({
        key: prior.key,
        value: typeof next === 'function' ? (next as (value: T) => T)(prior.value) : next,
      })),
    [],
  );
  return [current.value, set];
};

const EMPTY: string[] = [];

/**
 * The cursors a list has paged forward through (the last is the page shown; empty is the first
 * page), for lists whose API returns only `next_cursor`. `key` is everything the list's query is
 * read with besides the cursor: the route's validated search (`useValidSearch(Route)`), and any
 * path parameter or other input. Used like `useState<string[]>([])`.
 */
export const useCursorStack = (key: unknown) => useKeyedState<string[]>(key, EMPTY);

/**
 * The one cursor a list is read from (`undefined` is the first page), for lists whose API returns
 * `next_cursor` and `prev_cursor`. `key` as for `useCursorStack`. Used like `useState<string>()`.
 */
export const usePageCursor = (key: unknown) => useKeyedState<string | undefined>(key, undefined);
