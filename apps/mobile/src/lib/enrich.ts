import {
  AnswersSchema,
  MemberIndustryOptionSchema,
  MemberOptionsPageSchema,
  type ProfileSetSchema,
  ProfileSetsSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * P1 lifestyle and P2 career's reads and writes (MOD-04-MOB-04, P-0924). The industries are
 * `GET /v1/options/industries`; P1's questions are `GET /v1/me/profile-sets` and the member's
 * answers `GET /v1/me/answers` (P-0925, GAP-MOD04-53), saved through `PUT /v1/me/answers`, which
 * replaces only the sets it names.
 */

export type Industry = z.infer<typeof MemberIndustryOptionSchema>;
export type Answers = z.infer<typeof AnswersSchema>;

/**
 * One question P1 asks (`GET /v1/me/profile-sets`, P-0925): an option set with `in_profile`,
 * listed only once its consent is granted (faith, genotype). Its options are
 * `GET /v1/options/option-set.<key>`; `premium_only` sets complete P1 (P-0877).
 */
export type ProfileSet = z.infer<typeof ProfileSetSchema>;

export const INDUSTRIES_KEY = ['options', 'industries'] as const;
export const PROFILE_SETS_KEY = ['me', 'profile-sets'] as const;
export const ANSWERS_KEY = ['me', 'answers'] as const;

/** More pages than the catalogue can have (27 industries); a guard, not a limit. */
const PAGES_MAX = 10;

type Init = {
  params?: { path?: Record<string, string>; query?: Record<string, string> };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface EnrichClient {
  GET: Call;
  PUT: Call;
}

export interface EnrichCalls {
  industries: () => Promise<Industry[]>;
  profileSets: () => Promise<ProfileSet[]>;
  answers: () => Promise<Answers>;
  saveAnswers: (answers: Readonly<Record<string, readonly string[]>>) => Promise<Answers>;
}

export const createEnrichCalls = (client: EnrichClient): EnrichCalls => ({
  industries: async () => {
    const found: Industry[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const answer: z.infer<typeof MemberOptionsPageSchema> = parseResponse(
        MemberOptionsPageSchema,
        (
          await client.GET('/v1/options/{type}', {
            params: { path: { type: 'industries' }, ...(cursor ? { query: { cursor } } : {}) },
          })
        ).data,
      );
      for (const item of answer.items) {
        const industry = MemberIndustryOptionSchema.safeParse(item);
        if (industry.success) found.push(industry.data);
      }
      if (!answer.has_more || !answer.next_cursor) break;
      cursor = answer.next_cursor;
    }
    return found;
  },
  profileSets: async () =>
    parseResponse(ProfileSetsSchema, (await client.GET('/v1/me/profile-sets')).data).items,
  answers: async () => parseResponse(AnswersSchema, (await client.GET('/v1/me/answers')).data),
  saveAnswers: async (answers) =>
    parseResponse(
      AnswersSchema,
      (
        await client.PUT('/v1/me/answers', {
          body: {
            answers: Object.fromEntries(
              Object.entries(answers).map(([key, keys]) => [key, [...keys]]),
            ),
          },
        })
      ).data,
    ),
});

export const enrichCalls = createEnrichCalls(api as unknown as EnrichClient);

/** An industry's name for a search: its catalogue label, matched without case. */
export const matchesQuery = (label: string, query: string) =>
  label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

/**
 * One tap on an option of a P1 question: a single-select set takes that option (tapped again,
 * none); a multi-select one adds or removes it, up to `max_select`. "Prefer not to say" stands
 * alone (rule 5): choosing it clears the others, and choosing another clears it.
 */
export const toggleAnswer = (
  set: Pick<ProfileSet, 'multi_select' | 'max_select'>,
  chosen: readonly string[],
  option: string,
  preferNotToSay: ReadonlySet<string>,
): string[] => {
  if (chosen.includes(option)) return chosen.filter((key) => key !== option);
  if (preferNotToSay.has(option) || !set.multi_select) return [option];
  const kept = chosen.filter((key) => !preferNotToSay.has(key));
  if (set.max_select !== null && kept.length >= set.max_select) return kept;
  return [...kept, option];
};

/** The sets whose answer differs from the saved one: all `PUT /v1/me/answers` needs to name. */
export const changedSets = (
  saved: Readonly<Record<string, readonly string[]>>,
  edits: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> =>
  Object.fromEntries(
    Object.entries(edits)
      .filter(([key, keys]) => {
        const before = saved[key] ?? [];
        return keys.length !== before.length || keys.some((value) => !before.includes(value));
      })
      .map(([key, keys]) => [key, [...keys]]),
  );
