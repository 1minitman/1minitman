import { DISCOVERY_COUNT_CAP, DiscoveryCountSchema, PreferencesSchema } from '@1minitman/contracts';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * D1·F, the discovery filters (MOD-07-MOB-03, P-0732, TRX-510): the member's partner preferences
 * (`GET` and `PUT /v1/me/preferences`, one whole document) and the live count of a draft
 * (`POST /v1/discovery/count`, P-0731). The count is rounded down to a multiple of 5 from 5, capped
 * at 999 with `more`, and withheld below 5 (`few`): it is worded as approximate, never exact.
 */

export type Preferences = z.infer<typeof PreferencesSchema>;
export type DiscoveryCount = z.infer<typeof DiscoveryCountSchema>;

export const PREFERENCES_KEY = ['me', 'preferences'] as const;

/** The plan's bounds for the fields D1·F edits (as the schema checks them). */
export const DISTANCE_MIN = 1;
export const DISTANCE_MAX = 500;
export const AGE_MIN = 18;
export const AGE_MAX = 99;

/** Wait after the last change before counting (the 30-a-minute limit is shared with P3). */
export const COUNT_DEBOUNCE_MS = 600;

type Call = (path: string, init?: { body?: unknown }) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface FiltersClient {
  GET: Call;
  PUT: Call;
  POST: Call;
}

export interface FilterCalls {
  read: () => Promise<Preferences>;
  save: (preferences: Preferences) => Promise<Preferences>;
  count: (draft: Preferences) => Promise<DiscoveryCount>;
}

export const createFilterCalls = (client: FiltersClient): FilterCalls => ({
  read: async () => parseResponse(PreferencesSchema, (await client.GET('/v1/me/preferences')).data),
  save: async (preferences) =>
    parseResponse(
      PreferencesSchema,
      (await client.PUT('/v1/me/preferences', { body: preferences })).data,
    ),
  count: async (draft) =>
    parseResponse(
      DiscoveryCountSchema,
      (await client.POST('/v1/discovery/count', { body: draft })).data,
    ),
});

export const filterCalls = createFilterCalls(api as unknown as FiltersClient);

/** What is wrong with a draft D1·F can send, or null when it can go. */
export type DraftProblem = 'age_range' | 'no_intention';

export const draftProblem = (draft: Preferences): DraftProblem | null => {
  if (draft.age_min > draft.age_max) return 'age_range';
  if (draft.intentions.length === 0) return 'no_intention';
  return null;
};

/** Keeps a number inside bounds, as a whole number. */
export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(value)));

/** How a count reads: which copy key, and its `{count}`. */
export type CountWording =
  | { key: 'filters.count.about'; count: number }
  | { key: 'filters.count.more'; count: number }
  | { key: 'filters.count.few' }
  | { key: 'filters.count.none' };

export const countWording = (answer: DiscoveryCount): CountWording => {
  if (answer.more) return { key: 'filters.count.more', count: DISCOVERY_COUNT_CAP };
  if (answer.few) return { key: 'filters.count.few' };
  if (answer.count === 0) return { key: 'filters.count.none' };
  return { key: 'filters.count.about', count: answer.count };
};

export type LiveCount =
  | { state: 'idle' }
  | { state: 'counting'; last: DiscoveryCount | null }
  | { state: 'counted'; answer: DiscoveryCount }
  /** The last answer is kept but no longer matches the draft (429, an error, offline). */
  | { state: 'stale'; last: DiscoveryCount | null };

/**
 * Counts a draft `COUNT_DEBOUNCE_MS` after its last change, while it is valid and online. A new
 * change supersedes an answer still on its way. A failure keeps the last number, marked stale.
 */
export const useLiveCount = (
  draft: Preferences | null,
  online: boolean,
  count: FilterCalls['count'] = filterCalls.count,
): LiveCount => {
  const [live, setLive] = useState<LiveCount>({ state: 'idle' });
  const lastAnswer = useRef<DiscoveryCount | null>(null);
  const key = draft ? JSON.stringify(draft) : null;

  useEffect(() => {
    if (!draft || key === null) return;
    if (!online || draftProblem(draft)) {
      setLive({ state: 'stale', last: lastAnswer.current });
      return;
    }
    let current = true;
    setLive({ state: 'counting', last: lastAnswer.current });
    const timer = setTimeout(() => {
      count(draft).then(
        (answer) => {
          if (!current) return;
          lastAnswer.current = answer;
          setLive({ state: 'counted', answer });
        },
        () => {
          if (current) setLive({ state: 'stale', last: lastAnswer.current });
        },
      );
    }, COUNT_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // `key` stands for the draft's content: a new object with the same fields is not a change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, online, count]);

  return live;
};
