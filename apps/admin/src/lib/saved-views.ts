import { SAVED_VIEW_NAME_MAX, type AdminMe } from '@1minitman/contracts';
import { memberSearch, type MemberSearch } from './members';

// A09's saved views (P-0693, TRX-470; MOD-05 plan §5 "Directory"; the A04 API of GAP-MOD00-85):
// a view is the directory URL's filters and sort, saved under a name. A full email or phone
// number is never saved in one (GAP-MOD05-18): the query is built from the URL's search only,
// which never holds one, and is read back through `memberSearch`, which drops one; so neither a
// save nor an old or hand-written view can carry it into the URL or the API.

/** The module the directory's views are filed under. */
export const DIRECTORY_MODULE = 'A09';

export const VIEW_NAME_MAX = SAVED_VIEW_NAME_MAX;

/**
 * The query string a view saves: the directory's search as the URL would carry it (lists as
 * `a,b`), in a stable key order, with anything `memberSearch` refuses left out.
 */
export const viewQuery = (search: MemberSearch): string => {
  const clean = memberSearch(search as Record<string, unknown>);
  const params = new URLSearchParams();
  for (const key of Object.keys(clean).sort()) {
    const value = (clean as Record<string, unknown>)[key];
    if (value === undefined) continue;
    params.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  return params.toString();
};

/** The directory search a saved view opens: read as a URL would be, so the same rules hold. */
export const searchOfView = (query: string): MemberSearch => {
  const raw: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(query)) raw[key] = value;
  return memberSearch(raw);
};

/** A view's name: trimmed, 1–60 characters. */
export const viewNameError = (name: string): 'empty' | 'long' | undefined => {
  const trimmed = name.trim();
  if (trimmed === '') return 'empty';
  if ([...trimmed].length > VIEW_NAME_MAX) return 'long';
  return undefined;
};

/** Whether a view's query is the search now shown (the picker marks it as the current view). */
export const isCurrentView = (query: string, search: MemberSearch) =>
  viewQuery(searchOfView(query)) === viewQuery(search);

/** A role a view may be shared with: one the admin holds now (GAP-MOD01-71, P-0700). */
export interface ShareOption {
  id: string;
  name: string;
}

/**
 * The roles the save dialog offers, from `GET /me`: each role once (a role held in two scopes is
 * listed twice there), in the order given, without a break-glass grant (temporary and audited, so
 * never a team to share with). The API refuses any role the admin does not hold.
 */
export const shareOptions = (roles: AdminMe['roles']): ShareOption[] => {
  const seen = new Set<string>();
  const options: ShareOption[] = [];
  for (const role of roles) {
    if (role.is_break_glass || seen.has(role.id)) continue;
    seen.add(role.id);
    options.push({ id: role.id, name: role.name });
  }
  return options;
};

/**
 * Who an own view is shared with: `paused` while the API says the share is not live, because the
 * admin no longer holds the role (P-0723: it shows to no one else until the role comes back);
 * else the role's name, or `unknown` when `/me` does not list it yet; undefined when private.
 */
export const sharedWith = (
  sharedRoleId: string | null,
  shareActive: boolean | null,
  options: readonly ShareOption[],
): { kind: 'role'; name: string } | { kind: 'unknown' } | { kind: 'paused' } | undefined => {
  if (!sharedRoleId) return undefined;
  if (shareActive === false) return { kind: 'paused' };
  const option = options.find((item) => item.id === sharedRoleId);
  return option ? { kind: 'role', name: option.name } : { kind: 'unknown' };
};
