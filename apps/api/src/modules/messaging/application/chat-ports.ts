// Ports of the chat reads (MOD-08-API-05, P-0449).

/**
 * A signed URL for one of a member's media (#400's variant signer once wired; TRX-219). Until
 * then `nullChatSigner` answers null, which the contract allows: list and search show no photo.
 * Chat attachments (`chat_image`, `chat_voice`) have no rendition yet (GAP-MOD08-25).
 */
export interface ChatSigner {
  sign(input: { userId: string; mediaId: string }): Promise<string | null>;
}

export const nullChatSigner: ChatSigner = { sign: () => Promise.resolve(null) };

export interface ChatRow {
  conversationId: string;
  kind: string;
  state: string;
  otherUserId: string;
  /** Null when the other member's profile is not readable (hidden or blocked): a placeholder. */
  otherNickname: string | null;
  /** The other member's main photo, only when active and approved. */
  otherPhotoMediaId: string | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  unreadCount: number;
  holdsSlot: boolean;
  muted: boolean;
  readOnlyReason: string | null;
  /** The keyset position: last activity, in whole microseconds since the epoch. */
  sortKey: string;
}

export interface SearchHitRow {
  conversationId: string;
  otherUserId: string;
  otherNickname: string | null;
  otherPhotoMediaId: string | null;
  matched: 'nickname' | 'message';
  messageId: string | null;
  messageBody: string | null;
  messageCreatedAt: string | null;
  /** The keyset position: the hit's time in microseconds since the epoch, and an id. */
  sortKey: string;
  sortId: string;
}

export interface Position {
  key: string;
  id: string;
}

export interface ParticipantRow {
  conversationId: string;
  state: string;
  muted: boolean;
  archived: boolean;
  sendReadReceipts: boolean | null;
  readOnlyReason: string | null;
  unreadCount: number;
  lastReadMessageId: string | null;
}

export interface MessageRow {
  id: string;
  conversationId: string;
  senderId: string | null;
  kind: string;
  body: string | null;
  replyToId: string | null;
  effectKey: string | null;
  meetupId: string | null;
  safetyVerdict: string;
  safetyFlags: string[];
  createdAt: string;
  /** The keyset position: `created_at` in microseconds since the epoch. */
  cursorKey: string;
  deletedAt: string | null;
  attachments: { id: string; mediaId: string; ownerId: string; position: number }[];
  reactions: { messageId: string; userId: string; emoji: string; createdAt: string }[];
}

export interface MediaRow {
  id: string;
  mediaId: string;
  ownerId: string;
  position: number;
  messageId: string;
  kind: string;
  createdAt: string;
  /** The keyset position: the message's time in microseconds since the epoch. */
  cursorKey: string;
}

export interface WatermarkRow {
  userId: string;
  lastReadMessageId: string | null;
  lastReadAt: string | null;
}

export interface ChatReader {
  list(memberId: string, after: Position | undefined, limit: number): Promise<ChatRow[]>;
  /** The caller's own conversations, or the one given (null when they are not in it). */
  search(
    memberId: string,
    input: { pattern: string; conversationId?: string; after?: Position; limit: number },
  ): Promise<SearchHitRow[] | null>;
  /** The caller's participant row, or null when they are not in the conversation. */
  participant(memberId: string, conversationId: string): Promise<ParticipantRow | null>;
  thread(
    memberId: string,
    conversationId: string,
    before: Position | undefined,
    limit: number,
  ): Promise<MessageRow[]>;
  /** One message of a conversation the member reads (after a send), or null. */
  message(memberId: string, conversationId: string, messageId: string): Promise<MessageRow | null>;
  media(
    memberId: string,
    conversationId: string,
    after: Position | undefined,
    limit: number,
  ): Promise<MediaRow[]>;
  /** `read_watermark()` (migration 0082): the other member's read position, when shown. */
  watermark(memberId: string, conversationId: string): Promise<WatermarkRow | null>;
}
