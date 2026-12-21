import type { DeleteMessageResult, MarkReadResult } from '@1minitman/db';

// Ports of the conversation actions (MOD-08-API-07, P-0451): read marking, settings, reactions and
// delete.

/** What the read marking needs to decide whether the other member is told (rule 12). */
export interface ReadContext {
  otherUserId: string;
  state: string;
  /** The reader's effective choice: the per-chat override, else `user_settings`, else true. */
  readerSendsReceipts: boolean;
  blocked: boolean;
}

/** A message the member may react to, with who else is in its conversation. */
export interface ReactionTarget {
  messageId: string;
  conversationId: string;
  createdAt: string;
  otherUserId: string;
  /** Open, the member's row neither read-only nor hidden, the pair not blocked, not deleted. */
  writable: boolean;
}

export interface SettingsPatch {
  muted?: boolean | undefined;
  archived?: boolean | undefined;
  send_read_receipts?: boolean | null | undefined;
}

export interface ReactionRow {
  messageId: string;
  userId: string;
  emoji: string;
  createdAt: string;
}

export interface ActionsStore {
  /** Null when the member has no row in the conversation. */
  readContext(memberId: string, conversationId: string): Promise<ReadContext | null>;
  markRead(memberId: string, conversationId: string, messageId: string): Promise<MarkReadResult>;
  /** Writes the member's own settings; false when they have no row in the conversation. */
  patchSettings(memberId: string, conversationId: string, patch: SettingsPatch): Promise<boolean>;
  /** The message as the member reads it; null when they cannot read it. */
  reactionTarget(memberId: string, messageId: string): Promise<ReactionTarget | null>;
  /**
   * Replaces the member's reaction (delete and insert in one transaction). The same emoji again is
   * a replay (rule 22): the stored row comes back unchanged, with `replayed` true.
   */
  setReaction(
    memberId: string,
    target: ReactionTarget,
    emoji: string,
  ): Promise<ReactionRow & { replayed: boolean }>;
  /** True when a reaction of the member's was removed. */
  removeReaction(memberId: string, target: ReactionTarget): Promise<boolean>;
  deleteMessage(memberId: string, messageId: string): Promise<DeleteMessageResult>;
  /** The other member of a conversation the member takes part in. */
  otherMember(memberId: string, conversationId: string): Promise<string | null>;
}
