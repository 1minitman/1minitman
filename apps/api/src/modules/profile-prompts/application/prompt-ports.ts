/**
 * What PM8's service needs from storage (MOD-04-API-03, TRX-203): the catalogue, the member's
 * slots and their uploads. `infrastructure/prompt-store.ts` is the PostgreSQL adapter.
 */

export type PromptRow = {
  id: number;
  key: string;
  text_key: string;
  allows_text: boolean;
  allows_voice: boolean;
  sort: number;
};

export type AnswerRow = {
  position: number;
  prompt_id: number;
  kind: 'text' | 'voice';
  text: string | null;
  media_id: string | null;
  voice_duration_ms: number | null;
  /** P-0806: the member's own voice answer, signed for them (null for text or when unsignable). */
  voice_url: string | null;
  voice_url_expires_at: string | null;
  moderation_status: string;
  updated_at: string;
};

/** The member's own upload, for a voice answer. */
export type VoiceMedia = {
  kind: string;
  status: string;
  duration_ms: number | null;
};

/** The latest answer removed from a slot, for Undo. */
export type RemovedRow = {
  id: string;
  prompt_id: number;
  removed_by_kind: string | null;
  open: boolean;
};

export type AnswerWrite =
  | { promptId: number; kind: 'text'; text: string }
  | { promptId: number; kind: 'voice'; mediaId: string; durationMs: number };

export interface PromptStore {
  catalogue(): Promise<PromptRow[]>;
  memberLocale(memberId: string): Promise<string>;
  prompt(promptId: number): Promise<PromptRow | null>;
  voiceMedia(memberId: string, mediaId: string): Promise<VoiceMedia | null>;
  answers(memberId: string): Promise<AnswerRow[]>;
  /** Writes the slot; `prompt_in_use` when the prompt is live in another slot. */
  put(memberId: string, position: number, write: AnswerWrite): Promise<AnswerRow | 'prompt_in_use'>;
  /** Soft-removes the live answer; its `undo_until`, or null when the slot is empty. */
  remove(memberId: string, position: number, undoSeconds: number): Promise<string | null>;
  /** Restores the latest member-removed answer of the slot. */
  restore(
    memberId: string,
    position: number,
  ): Promise<AnswerRow | 'none' | 'window_closed' | 'slot_taken' | 'prompt_in_use'>;
}
