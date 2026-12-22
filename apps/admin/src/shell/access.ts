import type { AdminMe } from '@1minitman/contracts';
import { NAVIGATION, type NavGroup, type NavItem } from './navigation';
import { findNavEntry } from './page-title';

/**
 * What the signed-in admin may see (admin spec A04, stage B): the navigation filtered by the
 * permissions `GET /me` reports, and whether the page on screen is theirs to open. The API
 * enforces every permission itself; this only keeps the console from offering what it would
 * refuse.
 */
export type Holds = (key: string) => boolean;

export const holdsFrom = (me: Pick<AdminMe, 'permissions'> | undefined): Holds => {
  const keys = new Set(me?.permissions.map((item) => item.key));
  return (key) => keys.has(key);
};

/** Whether the admin may open the item: every admin, its permission, or one it is also for. */
export const mayOpen = (item: Pick<NavItem, 'permission' | 'alsoFor'>, holds: Holds): boolean =>
  item.permission === null || holds(item.permission) || (item.alsoFor ?? []).some(holds);

/** The groups and items this admin may open; a group left with no item is not shown. */
export const visibleNavigation = (holds: Holds, groups: readonly NavGroup[] = NAVIGATION) =>
  groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => mayOpen(item, holds)),
    }))
    .filter((group) => group.items.length > 0);

/**
 * The page on screen, for the admin: `open`; `no-role` when the account holds no role at all
 * ("Your account has no access yet", board A-A04f); `denied` when the page's view permission
 * is not theirs ("You can't open this page"). Pages outside the navigation (their own account,
 * a record reached from a list) are left to the API.
 */
export type PageAccess = 'open' | 'no-role' | 'denied';

export const pageAccess = (
  path: string,
  me: Pick<AdminMe, 'permissions' | 'roles'>,
): PageAccess => {
  const entry = findNavEntry(path);
  if (!entry) return 'open';
  if (me.roles.length === 0) return 'no-role';
  return mayOpen(entry.item, holdsFrom(me)) ? 'open' : 'denied';
};

/** Where `/` takes this admin: the first page of the navigation they may open. */
export const homePath = (me: Pick<AdminMe, 'permissions'> | undefined): string =>
  visibleNavigation(holdsFrom(me))[0]?.items[0]?.to ?? '/account/security';
