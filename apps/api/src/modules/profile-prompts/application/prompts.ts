import type { FieldError, PromptAnswerPut } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { AbuseRuleEvaluator } from '../../member-identity';
import type { AnswerRow, PromptRow, PromptStore } from './prompt-ports';

/**
 * PM8 · Your prompts (MOD-04-API-03; rules 13–15; TRX-203). Open to every plan (UF §12 D64): no
 * entitlement is read. Rule 14 (3 live answers, one per prompt and position, text xor voice) is the
 * schema's; this service adds what the schema cannot see: the prompt is active and allows the kind,
 * a text holds no contact details (`abuse_rules` for `prompt_text`), and a voice answer is the
 * member's own ready `voice_prompt` upload within `intro.voice_max_seconds` (rule 13). Transcribing
 * and moderating a voice answer (rule 15) is `media.transcribe`'s (MOD-04-WRK-02).
 */

export interface PromptsDeps {
  store: PromptStore;
  abuse: AbuseRuleEvaluator;
  /** `prompts.remove_undo_seconds` (0051). */
  undoSeconds: () => Promise<number>;
  /** `intro.voice_max_seconds`; the schema caps voice at 20 s whatever it says. */
  voiceMaxSeconds: () => Promise<number>;
  /** Profile strength counts prompts: API-01's recompute, once it lands (a no-op until then). */
  onProfileChanged?: (memberId: string) => Promise<void>;
}

const field = (path: string, code: FieldError['code'], message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

export interface MyPrompts {
  items: AnswerRow[];
  answered: number;
  voice: number;
}

export interface Prompts {
  catalogue(): Promise<PromptRow[]>;
  mine(memberId: string): Promise<MyPrompts>;
  put(memberId: string, position: number, body: PromptAnswerPut): Promise<AnswerRow>;
  remove(memberId: string, position: number): Promise<{ undo_until: string }>;
  restore(memberId: string, position: number): Promise<AnswerRow>;
}

export const createPrompts = (deps: PromptsDeps): Prompts => {
  const changed = (memberId: string) => deps.onProfileChanged?.(memberId) ?? Promise.resolve();

  return {
    catalogue: () => deps.store.catalogue(),

    async mine(memberId) {
      const items = await deps.store.answers(memberId);
      return {
        items,
        answered: items.length,
        voice: items.filter((item) => item.kind === 'voice').length,
      };
    },

    async put(memberId, position, body) {
      const prompt = await deps.store.prompt(body.prompt_id);
      if (!prompt) throw field('prompt_id', 'not_allowed', 'Not an active prompt');
      if (body.kind === 'text' && !prompt.allows_text) {
        throw field('kind', 'not_allowed', 'This prompt takes no text answer');
      }
      if (body.kind === 'voice' && !prompt.allows_voice) {
        throw field('kind', 'not_allowed', 'This prompt takes no voice answer');
      }

      let result: AnswerRow | 'prompt_in_use';
      if (body.kind === 'text') {
        const verdict = await deps.abuse.evaluate({
          surface: 'prompt_text',
          text: body.text,
          locale: await deps.store.memberLocale(memberId),
          userId: memberId,
        });
        if (verdict.blocked)
          throw field('text', 'contact_details', 'No contact details in a prompt');
        result = await deps.store.put(memberId, position, {
          promptId: prompt.id,
          kind: 'text',
          text: body.text,
        });
      } else {
        const media = await deps.store.voiceMedia(memberId, body.media_id);
        if (!media || media.kind !== 'voice_prompt') {
          throw field('media_id', 'not_allowed', 'Not a voice prompt of yours');
        }
        if (media.status !== 'active' || media.duration_ms === null) {
          throw new ProblemError('media_not_ready');
        }
        const maxMs = Math.min(await deps.voiceMaxSeconds(), 20) * 1000;
        if (media.duration_ms > maxMs)
          throw field('media_id', 'too_long', 'The voice note is too long');
        result = await deps.store.put(memberId, position, {
          promptId: prompt.id,
          kind: 'voice',
          mediaId: body.media_id,
          durationMs: media.duration_ms,
        });
      }
      if (result === 'prompt_in_use') throw new ProblemError('prompt_already_used');
      await changed(memberId);
      return result;
    },

    async remove(memberId, position) {
      const undoUntil = await deps.store.remove(memberId, position, await deps.undoSeconds());
      if (!undoUntil) throw new ProblemError('not_found');
      await changed(memberId);
      return { undo_until: undoUntil };
    },

    async restore(memberId, position) {
      const result = await deps.store.restore(memberId, position);
      if (result === 'none') throw new ProblemError('not_found');
      if (result === 'window_closed') throw new ProblemError('window_closed');
      if (result === 'slot_taken') throw new ProblemError('slot_taken');
      if (result === 'prompt_in_use') throw new ProblemError('prompt_already_used');
      await changed(memberId);
      return result;
    },
  };
};
