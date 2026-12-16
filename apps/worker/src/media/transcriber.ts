import type { ObjectTarget } from '@1minitman/storage';

// Voice-prompt transcription (MOD-04-WRK-02, rule 15; TRX-207). The provider is the owner's choice
// (GAP-MOD04-04); until it is made, the PLACEHOLDER adapter below stands in (GAP-MOD04-14).

export interface TranscriptionRequest {
  /** Where the voice object is: the adapter reads it with its own client. */
  source: { target: ObjectTarget; key: string };
  mimeType: string;
  durationMs: number | null;
  /** The member's app locale, a hint only. */
  languageHint: string;
  signal?: AbortSignal;
}

export interface Transcription {
  text: string;
  /** The language the provider heard, when it says. */
  language: string | null;
}

/**
 * The transcription port. `null` means no transcript: the answer then stays `pending`, so a person
 * reviews it (TRX-207). An adapter throws only for a failure worth a retry.
 */
export interface Transcriber {
  readonly name: string;
  transcribe(request: TranscriptionRequest): Promise<Transcription | null>;
}

/** The fixed text the PLACEHOLDER adapter returns in `local` and `test`. */
export const PLACEHOLDER_TRANSCRIPT = 'placeholder transcript';

/**
 * PLACEHOLDER (GAP-MOD04-14): no provider is chosen (GAP-MOD04-04). In `local` and `test` it returns
 * a fixed transcript so the pipeline runs end to end; anywhere else it returns `null`, so no voice
 * answer is approved without a real transcript: each one waits for a person. It holds no secret
 * and calls nothing.
 */
export const placeholderTranscriber = (appEnv: string): Transcriber => ({
  name: 'placeholder',
  transcribe: () =>
    Promise.resolve(
      appEnv === 'local' || appEnv === 'test'
        ? { text: PLACEHOLDER_TRANSCRIPT, language: null }
        : null,
    ),
});
