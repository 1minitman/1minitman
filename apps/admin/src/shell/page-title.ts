import type { Environment } from '@1minitman/contracts';
import { t } from '../lib/i18n';
import { NAVIGATION, type NavGroup, type NavItem } from './navigation';

/**
 * The browser tab title: "[STAGING] Members · 1minitman admin". The environment is shown in
 * every environment but production (admin spec A04).
 */
export const documentTitle = (page: string | undefined, environment: Environment | undefined) => {
  const prefix =
    environment && environment !== 'production' ? `[${environment.toUpperCase()}] ` : '';
  const suffix = t('admin.shell.title_suffix');
  return `${prefix}${page ? `${page} · ${suffix}` : suffix}`;
};

export interface Crumb {
  label: string;
  /** The last crumb is the current page and has no link. */
  to?: string;
}

export const findNavEntry = (path: string): { group: NavGroup; item: NavItem } | undefined => {
  // The longest route that the path is, or sits under.
  let best: { group: NavGroup; item: NavItem } | undefined;
  for (const group of NAVIGATION) {
    for (const item of group.items) {
      const under = path === item.to || path.startsWith(`${item.to}/`);
      if (under && (!best || item.to.length > best.item.to.length)) best = { group, item };
    }
  }
  return best;
};

/** Group › Module for a path in the navigation; nothing for a path that is not. */
export const breadcrumbsFor = (path: string): Crumb[] => {
  const entry = findNavEntry(path);
  if (!entry) return [];
  const group = t(entry.group.label);
  const item = t(entry.item.label);
  // A group with one item of the same name (Overview) is a first-level page: no crumbs.
  if (entry.group.items.length === 1 && group === item) return [];
  return [{ label: group, to: entry.group.items[0]?.to }, { label: item }];
};
