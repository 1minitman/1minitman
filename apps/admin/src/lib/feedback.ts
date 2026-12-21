import {
  FEEDBACK_PLATFORMS,
  type AdminFeedbackItemSchema,
  type AdminFeedbackWeekSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// A27's member feedback (MOD-14-ADM, P-0744; MOD-14-API-04, P-0572): read only, under
// support.tickets, scoped by the API (a country admin sees their countries' members only), newest
// first with every ISO week's count and average under the same filters. No "create a ticket from
// feedback" (GAP-MOD14-43, out of scope).

export type FeedbackItem = z.infer<typeof AdminFeedbackItemSchema>;
export type FeedbackWeek = z.infer<typeof AdminFeedbackWeekSchema>;
export type FeedbackPlatform = (typeof FEEDBACK_PLATFORMS)[number];
export { FEEDBACK_PLATFORMS };

/** The page's URL: the API's filters, with the dates as calendar days (UTC). */
export interface FeedbackSearch {
  rating?: number;
  screen?: string;
  platform?: FeedbackPlatform;
  version?: string;
  /** `YYYY-MM-DD`, the first day included. */
  from?: string;
  /** `YYYY-MM-DD`, the last day included. */
  to?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (value: unknown): value is string =>
  typeof value === 'string' && DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() !== '' && value.trim().length <= max
    ? value.trim()
    : undefined;

export const feedbackSearch = (raw: Record<string, unknown>): FeedbackSearch => {
  const search: FeedbackSearch = {};
  const rating = Number(raw.rating);
  if (Number.isInteger(rating) && rating >= 1 && rating <= 5) search.rating = rating;
  const screen = text(raw.screen, 60);
  if (screen) search.screen = screen;
  if (FEEDBACK_PLATFORMS.includes(raw.platform as FeedbackPlatform)) {
    search.platform = raw.platform as FeedbackPlatform;
  }
  const version = text(raw.version, 40);
  if (version) search.version = version;
  if (validDay(raw.from)) search.from = raw.from;
  if (validDay(raw.to)) search.to = raw.to;
  return search;
};

/** A "to" day before its "from" day: the console says so and asks for nothing. */
export const datesBackwards = (search: FeedbackSearch) =>
  search.from !== undefined && search.to !== undefined && search.to < search.from;

const nextDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

/** The API's query: `from` at the start of its day, `to` at the start of the day after (exclusive). */
export const feedbackQuery = (search: FeedbackSearch, cursor?: string) => ({
  ...(search.rating !== undefined ? { rating: search.rating } : {}),
  ...(search.screen ? { screen: search.screen } : {}),
  ...(search.platform ? { platform: search.platform } : {}),
  ...(search.version ? { version: search.version } : {}),
  ...(search.from ? { from: `${search.from}T00:00:00Z` } : {}),
  ...(search.to ? { to: `${nextDay(search.to)}T00:00:00Z` } : {}),
  ...(cursor ? { cursor } : {}),
});

/** Any filter set (the empty state then says nothing matches, not that there is nothing). */
export const isFiltered = (search: FeedbackSearch) => Object.keys(search).length > 0;

/**
 * The countries the admin's `support.tickets` covers when it is not global: the API shows only
 * their members' feedback, and the page says so. Null when it is global (all feedback).
 */
export const scopedCountries = (
  permissions: readonly {
    key: string;
    scopes: readonly { kind: string; value: string | null }[];
  }[],
): string[] | null => {
  const scopes = permissions.find((item) => item.key === 'support.tickets')?.scopes ?? [];
  if (scopes.some((scope) => scope.kind === 'global')) return null;
  return [
    ...new Set(
      scopes
        .filter((scope) => scope.kind === 'country' && scope.value)
        .map((scope) => scope.value!),
    ),
  ].sort();
};

/** Each week's share of the busiest week, for the bars (0 to 100). */
export const weekBars = (weeks: readonly FeedbackWeek[]) => {
  const most = Math.max(0, ...weeks.map((week) => week.count));
  return weeks.map((week) => ({
    ...week,
    share: most === 0 ? 0 : Math.round((week.count * 100) / most),
  }));
};

/** The average over the weeks shown, weighted by each week's count; null with no feedback. */
export const overallAverage = (weeks: readonly FeedbackWeek[]): number | null => {
  const count = weeks.reduce((sum, week) => sum + week.count, 0);
  if (count === 0) return null;
  const total = weeks.reduce((sum, week) => sum + week.average_rating * week.count, 0);
  return Math.round((total / count) * 100) / 100;
};
