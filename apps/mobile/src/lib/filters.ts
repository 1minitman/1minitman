import {
  DISCOVERY_COUNT_CAP,
  DiscoveryCountSchema,
  MemberLanguageOptionSchema,
  MemberOptionsPageSchema,
  PREFERENCE_LANGUAGES_MAX,
  PreferencesSchema,
} from '@1minitman/contracts';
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
/** P3's meter: the pool for the saved preferences (under `discovery`, so a save re-reads it). */
export const SAVED_COUNT_KEY = ['discovery', 'count', 'saved'] as const;

/** The plan's bounds for the fields D1·F edits (as the schema checks them). */
export const DISTANCE_MIN = 1;
export const DISTANCE_MAX = 500;
export const AGE_MIN = 18;
export const AGE_MAX = 99;

/** Wait after the last change before counting (the 30-a-minute limit is shared with P3). */
export const COUNT_DEBOUNCE_MS = 600;

type Call = (
  path: string,
  init?: {
    body?: unknown;
    params?: { path?: Record<string, string>; query?: Record<string, string> };
  },
) => Promise<{ data?: unknown }>;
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
  /** `GET /v1/discovery/count`: the pool for what is saved (P3's meter, P-0778). */
  savedCount: () => Promise<DiscoveryCount>;
  /** `GET /v1/options/languages`, every page: the languages P3 offers. */
  languages: () => Promise<Language[]>;
}

export type Language = z.infer<typeof MemberLanguageOptionSchema>;

/** At most this many language pages are read (a safety stop; the catalogue is one or two). */
const LANGUAGE_PAGES_MAX = 10;
export { PREFERENCE_LANGUAGES_MAX };

/**
 * P3's meter suggests relaxing a filter below this many matches. No config key holds it
 * (GAP-MOD04-05), so it is the plan's 10 here. With the rounded count, that is `few`, 0 or 5.
 */
export const POOL_RELAX_BELOW = 10;

export const relaxSuggested = (answer: DiscoveryCount) =>
  !answer.more && (answer.few || answer.count < POOL_RELAX_BELOW);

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
  savedCount: async () =>
    parseResponse(DiscoveryCountSchema, (await client.GET('/v1/discovery/count')).data),
  languages: async () => {
    const found: Language[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < LANGUAGE_PAGES_MAX; page += 1) {
      const answer: z.infer<typeof MemberOptionsPageSchema> = parseResponse(
        MemberOptionsPageSchema,
        (
          await client.GET('/v1/options/{type}', {
            params: { path: { type: 'languages' }, ...(cursor ? { query: { cursor } } : {}) },
          })
        ).data,
      );
      for (const item of answer.items) {
        const language = MemberLanguageOptionSchema.safeParse(item);
        if (language.success) found.push(language.data);
      }
      if (!answer.has_more || !answer.next_cursor) break;
      cursor = answer.next_cursor;
    }
    return found;
  },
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
