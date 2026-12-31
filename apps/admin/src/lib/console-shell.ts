import {
  ADMIN_NOTICE_LINKS,
  ADMIN_SEARCH_QUERY_MAX,
  ADMIN_SEARCH_QUERY_MIN,
} from '@1minitman/contracts';
import { DEFAULT_LOCALE, translate } from '@1minitman/i18n';
import { t, type MessageKey } from './i18n';
import { problemOf } from './problem';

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
  return t('admin.time.days_ago', { count: days });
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

/**
 * The approvals chip (GAP-MOD00-84): "N waiting for you" from `GET /approvals/count`, the whole
 * count with no cap; nothing at zero.
 */
export const approvalsChip = (waiting: number): string | undefined =>
  waiting > 0 ? t('admin.approvals_chip.label', { count: String(waiting) }) : undefined;

export type SearchTerm = { state: 'short' } | { state: 'long' } | { state: 'ready'; q: string };

/** The term as the API takes it: trimmed, 2 to 100 characters (GAP-MOD00-82). */
export const searchTerm = (raw: string): SearchTerm => {
  const q = raw.trim();
  if (q.length < ADMIN_SEARCH_QUERY_MIN) return { state: 'short' };
  if (q.length > ADMIN_SEARCH_QUERY_MAX) return { state: 'long' };
  return { state: 'ready', q };
};

/**
 * P-1027 (TRX-803): the server enforces `admin.search_query_min_chars` and `_max_chars` inside the
 * contract's 2..100, which the box checks. When the server refuses `q` as too short or too long
 * (a stricter key), the box says "keep typing" or "too long" without a number, since the key's
 * value is not known here; never an error. Any other failure is still a failure.
 */
export type SearchState = SearchTerm['state'] | 'refused_short' | 'refused_long';

export const searchStateAfter = (term: SearchTerm, error: unknown): SearchState => {
  if (term.state !== 'ready' || !error) return term.state;
  const problem = problemOf(error);
  if (problem.status !== 422) return term.state;
  const code = problem.errors.find((field) => field.path === 'q')?.code;
  return code === 'too_short' ? 'refused_short' : code === 'too_long' ? 'refused_long' : term.state;
};

/** One `@`, something before it, and a dot inside the part after it; no spaces. */
const isEmail = (q: string) => {
  const parts = q.split('@');
  if (parts.length !== 2 || /\s/.test(q)) return false;
  const [local, domain] = parts as [string, string];
  const dot = domain.indexOf('.');
  return local.length > 0 && dot > 0 && dot < domain.length - 1;
};
const PHONE = /^\+?[0-9][0-9 ()-]{6,}$/;

/**
 * An email or a phone: global search never looks members up by these (P-0893), so the sheet
 * points to the Members page, where the audited identifier search lives (rule 4).
 */
export const looksLikeIdentifier = (q: string): boolean => {
  const trimmed = q.trim();
  return isEmail(trimmed) || (PHONE.test(trimmed) && trimmed.replace(/[^0-9]/g, '').length >= 7);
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

/**
 * GAP-MOD00-31 (P-1316, TRX-1090): notice types the console words from the catalogue rather than
 * showing the row's title, which for them is data (for `job.failed`, the job's name). A notice
 * of such a type with no link (one raised before its writer set it) opens the same page.
 */
const WORDED_NOTICES: Record<string, { title: MessageKey; body: MessageKey; link: string }> = {
  'job.failed': {
    title: 'admin.notifications.job_failed_title',
    body: 'admin.notifications.job_failed_body',
    link: ADMIN_NOTICE_LINKS.jobs(),
  },
};

const wordedNotice = (type: string) =>
  Object.hasOwn(WORDED_NOTICES, type) ? WORDED_NOTICES[type] : undefined;

/** A notice's title and body as the console shows them. */
export const noticeText = (notice: { type: string; title: string; body: string | null }) => {
  const worded = wordedNotice(notice.type);
  return worded
    ? { title: t(worded.title, { job: notice.title }), body: t(worded.body) }
    : { title: notice.title, body: notice.body };
};

/** Where opening a notice goes: its own internal link, else its type's page, else nowhere. */
export const noticeLink = (notice: { type: string; link: string | null }): string | undefined =>
  internalLink(notice.link) ?? wordedNotice(notice.type)?.link;
