import { createRoute } from '@hono/zod-openapi';
import {
  MyPromptsSchema,
  PromptAnswerPutSchema,
  PromptAnswerSchema,
  PromptListSchema,
  PromptPositionParamSchema,
  PromptRemovedSchema,
} from '../schemas/member-prompts';
import { MEMBER_TOKEN_SECURITY, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// PM8 · Your prompts (MOD-04-API-03; plan §4.1; rules 13–15; TRX-203). Every route takes the member
// access token; prompts are open to every plan (UF §12 D64). Idempotency is natural: a slot is
// replaced, removed or restored as a whole.

const common = {
  tags: ['Member prompts'],
  security: MEMBER_TOKEN_SECURITY,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
};
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const AUTH_PROBLEMS = ['unauthenticated', 'session_expired', 'dependency_unavailable'] as const;

export const promptsCatalogueRoute = createRoute({
  ...common,
  method: 'get',
  path: '/prompts',
  summary: 'The prompt catalogue (PM8)',
  description: 'Active prompts in their order; the words are each prompt’s `text_key`.',
  responses: {
    ...problemResponses(...AUTH_PROBLEMS),
    200: { description: 'The active prompts.', content: json(PromptListSchema) },
  },
});

export const myPromptsRoute = createRoute({
  ...common,
  method: 'get',
  path: '/me/prompts',
  summary: "The member's prompt answers (PM8, PM1)",
  description: 'Up to 3 live answers by position, with the count answered and the voice count.',
  responses: {
    ...problemResponses(...AUTH_PROBLEMS),
    200: { description: 'The answers.', content: json(MyPromptsSchema) },
  },
});

export const myPromptPutRoute = createRoute({
  ...common,
  method: 'put',
  path: '/me/prompts/{position}',
  summary: 'Answer a prompt in a slot (PM8)',
  description:
    'Replaces the slot. A text answer is 1–150 characters, refused on contact details ' +
    '(`abuse_rules` for `prompt_text`, 422 `validation` with `contact_details`). A voice answer is ' +
    "the member's own `voice_prompt` upload, ready and within `intro.voice_max_seconds` (409 " +
    '`media_not_ready` otherwise). The prompt must allow that kind (422), and may be live in no ' +
    'other slot (409 `prompt_already_used`). A new answer is `pending` moderation.',
  request: {
    params: PromptPositionParamSchema,
    body: { content: json(PromptAnswerPutSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...AUTH_PROBLEMS,
      'validation',
      'not_found',
      'prompt_already_used',
      'media_not_ready',
    ),
    200: { description: 'The answer.', content: json(PromptAnswerSchema) },
  },
});

export const myPromptDeleteRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/me/prompts/{position}',
  summary: 'Remove a prompt answer (PM8)',
  description:
    'Removes the answer in the slot; it may be restored until `undo_until` ' +
    '(`prompts.remove_undo_seconds`). 404 when the slot is empty.',
  request: { params: PromptPositionParamSchema },
  responses: {
    ...problemResponses(...AUTH_PROBLEMS, 'validation', 'not_found'),
    200: { description: 'Removed.', content: json(PromptRemovedSchema) },
  },
});

export const myPromptRestoreRoute = createRoute({
  ...common,
  method: 'post',
  path: '/me/prompts/{position}/restore',
  summary: 'Undo removing a prompt answer (PM8)',
  description:
    'Restores the latest answer removed from the slot while its undo window is open. 410 ' +
    '`window_closed` after it; 409 `slot_taken` when the slot has a live answer again, 409 ' +
    '`prompt_already_used` when its prompt is live in another slot; 404 when nothing was ' +
    'removed there.',
  request: { params: PromptPositionParamSchema },
  responses: {
    ...problemResponses(
      ...AUTH_PROBLEMS,
      'validation',
      'not_found',
      'window_closed',
      'slot_taken',
      'prompt_already_used',
    ),
    200: { description: 'The restored answer.', content: json(PromptAnswerSchema) },
  },
});
