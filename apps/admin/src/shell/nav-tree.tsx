import { cn } from '@1minitman/ui-web';
import { Link, useRouterState } from '@tanstack/react-router';
import {
  ChartColumn,
  ChevronDown,
  FileText,
  Globe,
  Heart,
  LayoutGrid,
  LifeBuoy,
  Lock,
  Send,
  Shield,
  SlidersHorizontal,
  TrendingUp,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { countText, type QueueCount } from './queue-counts';
import { t, type MessageKey } from '../lib/i18n';
import type { NavGroup } from './navigation';
import { isCurrentItem } from './page-title';

const ICONS: Partial<Record<MessageKey, LucideIcon>> = {
  'admin.nav.group_overview': LayoutGrid,
  'admin.nav.group_members': Users,
  'admin.nav.group_trust_and_safety': Shield,
  'admin.nav.group_revenue': TrendingUp,
  'admin.nav.group_engagement': Heart,
  'admin.nav.group_communications': Send,
  'admin.nav.group_support': LifeBuoy,
  'admin.nav.group_content_and_cms': FileText,
  'admin.nav.group_platform_and_config': SlidersHorizontal,
  'admin.nav.group_network_and_security': Globe,
  'admin.nav.group_analytics': ChartColumn,
  'admin.nav.group_admin_and_access': Lock,
};

export interface NavTreeProps {
  /** The groups to show: the whole navigation, or what this admin may open (`visibleNavigation`). */
  groups: readonly NavGroup[];
  /** The group that holds the current page, if any. */
  currentGroup: NavGroup | undefined;
  /** Groups shown open, by label key. */
  expanded: ReadonlySet<string>;
  onToggleGroup: (group: NavGroup) => void;
  /** Icons only (the 64 px rail): headings show no label and no items. */
  rail?: boolean;
  /** Larger targets for touch (the drawer below 1024 px). */
  touch?: boolean;
  onNavigate?: () => void;
  /** Review queue counts by navigation path (P-0893): "14 · 3 overdue" beside the item. */
  counts?: ReadonlyMap<string, QueueCount>;
}

/**
 * The grouped navigation (admin spec A04). Group headings are buttons with `aria-expanded`;
 * the current page is marked with `aria-current`. The shell passes the groups this admin may
 * open (MOD-00-ADM-03); a page with no session (the component gallery) gets them all.
 */
export const NavTree = ({
  groups,
  currentGroup,
  expanded,
  onToggleGroup,
  rail = false,
  touch = false,
  onNavigate,
  counts,
}: NavTreeProps) => {
  const path = useRouterState({ select: (state) => state.location.pathname });
  return (
    <ul className="flex flex-col gap-0.5">
      {groups.map((group) => {
        const Icon = ICONS[group.label] ?? LayoutGrid;
        const open = !rail && expanded.has(group.label);
        const name = t(group.label);
        const listId = `nav-${group.label.replaceAll('.', '-')}`;
        return (
          <li key={group.label}>
            <button
              type="button"
              // On the rail the button opens the navigation drawer; it expands nothing in place.
              aria-expanded={rail ? undefined : open}
              aria-haspopup={rail ? 'dialog' : undefined}
              aria-controls={rail ? undefined : listId}
              aria-label={rail ? name : undefined}
              title={rail ? name : undefined}
              data-testid={`shell.nav.group.${group.label.replace('admin.nav.group_', '')}`}
              onClick={() => onToggleGroup(group)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-sm text-body-sm font-bold hover:bg-surface hover:text-fg',
                touch ? 'min-h-11' : 'min-h-10',
                rail ? 'justify-center' : 'px-2.5 text-left',
                group.label === currentGroup?.label ? 'text-fg' : 'text-fg-2',
                rail && group.label === currentGroup?.label && 'bg-sunken',
              )}
            >
              <Icon aria-hidden focusable={false} className="size-4.5 shrink-0" />
              {rail ? null : (
                <>
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <ChevronDown
                    aria-hidden
                    focusable={false}
                    className={cn(
                      // P-1080 (TRX-856): no rotation animation under reduced motion.
                      'size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none',
                      open && 'rotate-180',
                    )}
                  />
                </>
              )}
            </button>
            {open ? (
              <ul id={listId} className="flex flex-col gap-0.5 pb-1">
                {group.items.map((item) => (
                  <li key={item.to}>
                    <Link
                      to={item.to}
                      onClick={onNavigate}
                      className={cn(
                        'flex items-center rounded-sm py-1 pr-2.5 pl-9.5 text-body-sm font-semibold text-fg-2 hover:bg-surface hover:text-fg',
                        touch ? 'min-h-11' : 'min-h-9',
                        isCurrentItem(item, path) && 'bg-sunken font-extrabold text-fg',
                      )}
                      aria-current={isCurrentItem(item, path) ? 'page' : undefined}
                      activeOptions={{ exact: true }}
                    >
                      <span className="min-w-0 flex-1 truncate">{t(item.label)}</span>
                      {counts?.get(item.to) ? (
                        <span
                          className="ms-2 shrink-0 text-caption font-semibold text-fg-2 tabular-nums"
                          data-testid="nav.queue_count"
                        >
                          {countText(counts.get(item.to)!)}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
};
