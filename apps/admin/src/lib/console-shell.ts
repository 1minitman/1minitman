import { ADMIN_SEARCH_QUERY_MAX, ADMIN_SEARCH_QUERY_MIN } from '@1minitman/contracts';
import { DEFAULT_LOCALE, translate } from '@1minitman/i18n';
import { t, type MessageKey } from './i18n';

// A04 stage B, second half (MOD-00-ADM-03b): pure helpers for the bell, the notifications page,
// the global search and the approvals chip. Boards A-A04a, A-A04b and A-A04d.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "18 min ago", "5 h ago", "1 day ago", "2 days ago" (board A-A04d). */
export const relativeTime = (iso: string, now: number = Date.now()): string => {
  const elapsed = Math.max(0, now - new Date(iso).getTime());
  if (elapsed < MINUTE) return t('admin.time.just_now');
  if (elapsed < HOUR) return t('admin.time.minutes_ago', { count: Math.floor(elapsed / MINUTE) });
  if (elapsed < DAY) return t('admin.time.hours_ago', { count: Math.floor(elapsed / HOUR) });
  const days = Math.floor(elapsed / DAY);
  return days === 1 ? t('admin.time.day_ago') : t('admin.time.days_ago', { count: days });
};

/** Priority 1 is high: the "Urgent" mark and the banner ([SQL] `admin_notifications`). */
export const isUrgent = (notice: { priority: number }) => notice.priority === 1;

/** The badge on the bell: the count, at most "99+"; nothing at zero. */
export const unreadBadge = (unread: number): string | undefined =>
  unread <= 0 ? undefined : unread > 99 ? '99+' : String(unread);

/** The bell's name: "Notifications", with the unread count when there is one. */
export const bellLabel = (unread: number) =>
  unread > 0
    ? t('admin.notifications.bell_unread', { count: unread })
    : t('admin.notifications.title');

/** How many approvals the chip reads at most (GAP-MOD00-84). */
export const APPROVALS_CHIP_LIMIT = 100;

/**
 * The approvals chip (GAP-MOD00-84): "N waiting for you", "100+ waiting for you" when there are
 * more than one page holds; nothing at zero.
 */
export const approvalsChip = (waiting: number, hasMore: boolean): string | undefined => {
  if (waiting <= 0) return undefined;
  const count = hasMore ? `${APPROVALS_CHIP_LIMIT}+` : String(waiting);
  return t('admin.approvals_chip.label', { count });
};

export type SearchTerm = { state: 'short' } | { state: 'long' } | { state: 'ready'; q: string };

/** The term as the API takes it: trimmed, 2 to 100 characters (GAP-MOD00-82). */
export const searchTerm = (raw: string): SearchTerm => {
  const q = raw.trim();
  if (q.length < ADMIN_SEARCH_QUERY_MIN) return { state: 'short' };
  if (q.length > ADMIN_SEARCH_QUERY_MAX) return { state: 'long' };
  return { state: 'ready', q };
};

/** A result group's heading: the catalogue's label for the type, or the type's own name. */
export const searchTypeLabel = (type: string): string =>
  (translate(DEFAULT_LOCALE, `admin.search.type.${type}` as MessageKey) as string | undefined) ??
  type;

/** The next option of a list box when the arrow keys move: wraps at both ends. */
export const moveActive = (active: number, count: number, step: 1 | -1): number => {
  if (count <= 0) return -1;
  if (active < 0) return step === 1 ? 0 : count - 1;
  return (active + step + count) % count;
};

/**
 * A link a notice or a search result may follow: a path inside the console ("/x"), never another
 * site ("https://…", "//host") or a scheme. Anything else is no link, so a future writer of
 * `link` cannot turn the bell or the search into an open redirect.
 */
export const internalLink = (link: string | null | undefined): string | undefined =>
  typeof link === 'string' && /^\/(?![/\\])/.test(link) ? link : undefined;
