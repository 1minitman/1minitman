import { z } from '@hono/zod-openapi';

// PM8 · Your prompts (MOD-04-API-03; plan §4.1; rules 13–15; TRX-203). Up to 3 answers, one per
// prompt and per position, each a text of 1–150 characters or a voice note; open to every plan.

/** One active prompt of the catalogue (A24); its words are `text_key` in the catalogue. */
export const PromptSchema = z
  .object({
    id: z.number().int().positive(),
    key: z.string(),
    text_key: z.string(),
    allows_text: z.boolean(),
    allows_voice: z.boolean(),
    sort: z.number().int(),
  })
  .openapi('Prompt');

/** `GET /v1/prompts`: the active catalogue, in its order. */
export const PromptListSchema = z.object({ items: z.array(PromptSchema) }).openapi('PromptList');

export const PROMPT_ANSWER_KINDS = ['text', 'voice'] as const;
export const PROMPT_POSITIONS = [1, 2, 3] as const;
export const PROMPT_TEXT_MAX = 150;

/** A live answer in its slot. `moderation_status` starts `pending` (A13 reviews it). */
export const PromptAnswerSchema = z
  .object({
    position: z.number().int().min(1).max(3),
    prompt_id: z.number().int().positive(),
    kind: z.enum(PROMPT_ANSWER_KINDS),
    text: z.string().nullable(),
    media_id: z.uuid().nullable(),
    voice_duration_ms: z.number().int().nullable(),
    /**
     * The member's own voice answer, signed for them to play back, while pending moderation too
     * (P-0806, GAP-MOD04-52); null for text, or before the recording is processed or without storage.
     */
    voice_url: z.url().nullable(),
    voice_url_expires_at: z.iso.datetime().nullable(),
    moderation_status: z.string(),
    updated_at: z.iso.datetime(),
  })
  .openapi('PromptAnswer');

/** `GET /v1/me/prompts`: the live answers by position, and PM1's "2 of 3 answered · 1 voice". */
export const MyPromptsSchema = z
  .object({
    items: z.array(PromptAnswerSchema),
    answered: z.number().int().min(0).max(3),
    voice: z.number().int().min(0).max(3),
  })
  .openapi('MyPrompts');

/** The slot in the path: 1, 2 or 3. */
export const PromptPositionParamSchema = z.object({
  position: z.coerce
    .number()
    .int()
    .min(1)
    .max(3)
    .openapi({ param: { name: 'position', in: 'path' }, example: 1 }),
});

/**
 * `PUT /v1/me/prompts/{position}`: a text answer, trimmed, 1–150 characters; or a voice answer, the
 * member's own ready `voice_prompt` upload (its length comes from the upload).
 */
export const PromptAnswerPutSchema = z
  .union([
    z
      .object({
        prompt_id: z.number().int().positive(),
        kind: z.literal('text'),
        text: z.string().trim().min(1).max(PROMPT_TEXT_MAX),
      })
      .strict(),
    z
      .object({
        prompt_id: z.number().int().positive(),
        kind: z.literal('voice'),
        media_id: z.uuid(),
      })
      .strict(),
  ])
  .openapi('PromptAnswerPut');
export type PromptAnswerPut = z.infer<typeof PromptAnswerPutSchema>;

/** `DELETE /v1/me/prompts/{position}`: removed; it may be restored until `undo_until`. */
export const PromptRemovedSchema = z
  .object({ undo_until: z.iso.datetime() })
  .openapi('PromptRemoved');
