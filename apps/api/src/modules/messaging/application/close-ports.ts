import type {
  CloseConversationInput,
  CloseConversationResult,
  ClosedConversation,
} from '@1minitman/db';

// Ports of unmatch and the one close path (MOD-08-API-09, P-0453).

export type UnmatchOutcome =
  /** The conversations this unmatch closed (none when the match was no longer active). */
  | { ok: true; closed: ClosedConversation[] }
  /** No such match, or the member is not one of its pair. */
  | { ok: false; refusal: 'not_participant' };

export interface CloseStore {
  /** `unmatch()` (migrations 0081, 0091) in the member's transaction, then what it closed. */
  unmatch(memberId: string, matchId: string): Promise<UnmatchOutcome>;
  /** `close_conversation()` (migration 0091) in the actor's member transaction. */
  close(input: CloseConversationInput): Promise<CloseConversationResult>;
}
