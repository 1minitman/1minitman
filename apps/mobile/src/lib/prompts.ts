import {
  MyPromptsSchema,
  PROMPT_TEXT_MAX,
  PromptAnswerSchema,
  PromptListSchema,
  PromptRemovedSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * PM8 prompts (MOD-04-MOB-03, P-0799, TRX-574): the catalogue (`GET /v1/prompts`), the member's
 * answers in slots 1–3 (`GET /v1/me/prompts`), a text answer (`PUT /v1/me/prompts/{position}`, 1–150
 * characters, trimmed), removal (`DELETE`, with Undo until `undo_until`) and its Undo (`POST
 * …/restore`). Online only: an answer is not queued. Voice answers are P-0800.
 */

export type Prompt = z.infer<typeof PromptListSchema>['items'][number];
export type PromptAnswer = z.infer<typeof PromptAnswerSchema>;
export type MyPrompts = z.infer<typeof MyPromptsSchema>;
export { PROMPT_TEXT_MAX };

export const PROMPT_POSITIONS = [1, 2, 3] as const;
export type PromptPosition = (typeof PROMPT_POSITIONS)[number];

export const PROMPTS_KEY = ['prompts'] as const;
export const MY_PROMPTS_KEY = ['me', 'prompts'] as const;

type Call = (
  path: string,
  init?: { body?: unknown; params?: { path?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface PromptsClient {
  GET: Call;
  PUT: Call;
  POST: Call;
  DELETE: Call;
}

export interface PromptCalls {
  catalogue: () => Promise<Prompt[]>;
  mine: () => Promise<MyPrompts>;
  answerText: (position: PromptPosition, promptId: number, text: string) => Promise<PromptAnswer>;
  remove: (position: PromptPosition) => Promise<{ undo_until: string }>;
  restore: (position: PromptPosition) => Promise<PromptAnswer>;
}

const slot = (position: PromptPosition) => ({ params: { path: { position: String(position) } } });

export const createPromptCalls = (client: PromptsClient): PromptCalls => ({
  catalogue: async () =>
    parseResponse(PromptListSchema, (await client.GET('/v1/prompts')).data).items.sort(
      (a, b) => a.sort - b.sort,
    ),
  mine: async () => parseResponse(MyPromptsSchema, (await client.GET('/v1/me/prompts')).data),
  answerText: async (position, promptId, text) =>
    parseResponse(
      PromptAnswerSchema,
      (
        await client.PUT('/v1/me/prompts/{position}', {
          ...slot(position),
          body: { prompt_id: promptId, kind: 'text', text: text.trim() },
        })
      ).data,
    ),
  remove: async (position) =>
    parseResponse(
      PromptRemovedSchema,
      (await client.DELETE('/v1/me/prompts/{position}', slot(position))).data,
    ),
  restore: async (position) =>
    parseResponse(
      PromptAnswerSchema,
      (await client.POST('/v1/me/prompts/{position}/restore', slot(position))).data,
    ),
});

export const promptCalls = createPromptCalls(api as unknown as PromptsClient);

/** Code points, as the API counts the text. */
export const textLength = (text: string) => Array.from(text.trim()).length;

/** The prompts a slot may take: text answers allowed, and not already answered in another slot. */
export const promptsFor = (
  catalogue: readonly Prompt[],
  answers: readonly PromptAnswer[],
  position: PromptPosition,
): Prompt[] => {
  const taken = new Set(
    answers.filter((answer) => answer.position !== position).map((answer) => answer.prompt_id),
  );
  return catalogue.filter((prompt) => prompt.allows_text && !taken.has(prompt.id));
};
