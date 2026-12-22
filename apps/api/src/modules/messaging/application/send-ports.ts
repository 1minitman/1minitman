import type { RecordMessageFailureInput, SendMessageInput, SendMessageResult } from '@1minitman/db';

// Ports of the chat send (MOD-08-API-06, P-0450).

export interface SendContext {
  otherUserId: string;
  /** `conversations.message_count` before this send (rule 14's early chat). */
  messageCount: number;
  maxChars: number;
  earlyCount: number;
}

export interface SendStore {
  /** The conversation as the sender sees it; null when they are not in it. */
  context(memberId: string, conversationId: string): Promise<SendContext | null>;
  /** `send_message()` (migration 0084), in the member's transaction. */
  send(memberId: string, input: SendMessageInput): Promise<SendMessageResult>;
  /** `record_message_failure()` (migration 0084): the ES6 row, a hash and never the body. */
  recordFailure(memberId: string, input: RecordMessageFailureInput): Promise<void>;
  /**
   * P-0804: the stored transcript of the sender's own chat voice note, read at each send (never
   * cached), so it is checked as text is; null when there is none yet or it is not theirs.
   */
  voiceTranscript(memberId: string, mediaId: string): Promise<string | null>;
  /**
   * P-0862 (GAP-MOD08-67): whether any of the sender's own attachments is still on its way
   * (processing, moderation pending or flagged, a voice note without its transcript): 409.
   */
  mediaNotReady(memberId: string, mediaIds: readonly string[]): Promise<boolean>;
}

/** One counted hit of a rate-limit policy for the member (`checkRateLimit`). */
export type SendLimiter = (
  policy: 'messages.user' | 'messages.daily',
  memberId: string,
) => Promise<
  | { outcome: 'allowed' | 'skipped' }
  | { outcome: 'limited' | 'locked'; retryAfterSeconds: number }
  | { outcome: 'unavailable'; refuse: boolean }
>;

/** A frame for one member's channel (the gateway's `publishToUser`). */
export type PublishToUser = (
  userId: string,
  frame: { type: string; data: Record<string, unknown> },
) => Promise<unknown>;
