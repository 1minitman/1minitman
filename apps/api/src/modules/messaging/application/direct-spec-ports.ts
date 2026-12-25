import type { DmAnswerResult, SendDirectSpecInput, SendDirectSpecResult } from '@1minitman/db';
import type { SpamSignals } from '../domain/spam-score';
import type { Position } from './chat-ports';

// Ports of Direct Specs and DM requests (MOD-08-API-08, P-0452).

export interface InboxRow {
  id: string;
  conversationId: string;
  kind: 'direct_spec' | 'group_member';
  status: 'pending' | 'filtered';
  note: string;
  promptAnswerId: string | null;
  isCrossBorder: boolean;
  createdAt: Date;
  expiresAt: Date;
  /** created_at in whole microseconds since the epoch: the cursor's key, exact. */
  cursorKey: string;
  sender: {
    userId: string;
    nickname: string;
    age: number;
    isVerified: boolean;
    mainPhotoMediaId: string | null;
  };
}

export interface AnswerContext {
  senderId: string;
  conversationId: string;
}

export interface DirectSpecStore {
  /** `send_direct_spec()` (migration 0089) in the member's transaction. */
  send(memberId: string, input: SendDirectSpecInput): Promise<SendDirectSpecResult>;
  /** The member's requests in `list`, newest first, after `after`; senders they may see only. */
  inbox(
    memberId: string,
    list: 'pending' | 'filtered',
    after: Position | undefined,
    limit: number,
  ): Promise<InboxRow[]>;
  /** The sender and conversation of a request the member received; null otherwise. */
  answerContext(memberId: string, requestId: string): Promise<AnswerContext | null>;
  accept(memberId: string, requestId: string, slotLimit: number | null): Promise<DmAnswerResult>;
  decline(memberId: string, requestId: string): Promise<DmAnswerResult>;
  /** Slots the member took since 00:00 UTC (TRX-001's count). */
  openedToday(memberId: string): Promise<number>;
  config(key: string): Promise<unknown>;
  /**
   * The sender's own facts for the spam score (P-0782), read before the request is written; the
   * decline share looks back `recentDays` (`dm_request.spam_weights`, P-1002).
   */
  spamSignals(memberId: string, recentDays: number): Promise<Omit<SpamSignals, 'noteFlagged'>>;
}
