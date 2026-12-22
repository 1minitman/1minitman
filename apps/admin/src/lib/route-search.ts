import { useMemo } from 'react';

// A page's URL search, as its own validator accepts it (P-0830, TRX-604; coordinator, 22 Dec 2026).
//
// The router builds each route's search as the parent's search plus the route's own validated
// keys, and the root route has no validator, so every raw URL parameter (a stray key, a bad value
// the validator dropped) is still there next to the validated ones. Sent on to the API, a bad one
// is refused (422) and the page fails to load. The root cannot strip them: a child's validator is
// given its parent's search. So every page reads its search through this hook, which runs the
// route's own validator again; `route-search.test.ts` fails if a route with a validator does not.

type Validator<T> = (raw: Record<string, unknown>) => T;

/** A route as the hook needs it; the answer's type is the route's own validated search. */
interface SearchRoute {
  useSearch: () => unknown;
  options: { validateSearch?: unknown };
  types: { searchSchema: unknown };
}

/** The validator's own answer for what the router holds: only the keys it accepts. */
export const validSearch = <T>(validate: Validator<T>, held: unknown): T =>
  validate(typeof held === 'object' && held !== null ? (held as Record<string, unknown>) : {});

/**
 * `Route.useSearch()`, read again through the route's own `validateSearch`. The answer keeps its
 * identity while the router's search does, so a page's effects and memos do not run again.
 */
export const useValidSearch = <R extends SearchRoute>(route: R): R['types']['searchSchema'] => {
  const held = route.useSearch();
  const validate = route.options.validateSearch;
  return useMemo(() => {
    if (typeof validate !== 'function') {
      throw new Error('useValidSearch: this route has no validateSearch function');
    }
    return validSearch(validate as Validator<R['types']['searchSchema']>, held);
  }, [validate, held]);
};
