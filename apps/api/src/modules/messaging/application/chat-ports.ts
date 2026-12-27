import {
  signEach,
  type PhotoVariant,
  type SignedWithVariants,
} from '../../member-profile/application/photo-variants';

// Ports of the chat reads (MOD-08-API-05, P-0449).

/** A short-lived read URL and when it lapses. */
export interface SignedMedia {
  url: string;
  expiresAt: string;
  /** A voice note's length (P-0862, from `chat_media_variants()`); null for an image. */
  durationMs?: number | null;
}

/**
 * The chat reads' signer (#400's variant signer; TRX-219).
 * - `attachments`: chat attachments and intro voice notes, only those `viewerId` may see
 *   (`chat_media_variants()`, migration 0230, P-0809). The answer maps media id to URL; an id left
 *   out signs to null.
 * - `photo`: the other member's main photo (the chat list, search, the request card), only when
 *   shown (P-0825); null otherwise, which the contract allows. With `variant` (P-1106) only
 *   that named size, null when the photo has none.
 */
export interface ChatSigner {
  photo(input: { userId: string; mediaId: string; variant?: PhotoVariant }): Promise<string | null>;
  /**
   * P-1106: the main photo and its three sizes after one shown/approved check; null when the main
   * does not sign. Absent on a signer without that path: {@link signChatPhoto} falls back.
   */
  photoWithVariants?(input: {
    userId: string;
    mediaId: string;
  }): Promise<SignedWithVariants | null>;
  attachments(
    viewerId: string,
    mediaIds: readonly string[],
  ): Promise<ReadonlyMap<string, SignedMedia>>;
}

/** The other member's photo with its sizes (P-1106): one check when the signer can, else each. */
export const signChatPhoto = (
  signer: ChatSigner,
  userId: string,
  mediaId: string,
): Promise<SignedWithVariants | null> =>
  signer.photoWithVariants
    ? signer.photoWithVariants({ userId, mediaId })
    : signEach((variant) => signer.photo({ userId, mediaId, ...(variant ? { variant } : {}) }));

export const nullChatSigner: ChatSigner = {
  photo: () => Promise.resolve(null),
  attachments: () => Promise.resolve(new Map()),
};

export interface ChatRow {
  conversationId: string;
  kind: string;
  /** The match a match chat came from (D10's Unmatch); null for a Direct Spec chat. */
  matchId: string | null;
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

export interface OtherMemberRow {
  /** The conversation's match (D10's Unmatch, P-0837); null for a Direct Spec chat. */
  matchId: string | null;
  userId: string;
  nickname: string | null;
  /** The main photo, only when active and approved and the profile readable. */
  mainPhotoMediaId: string | null;
  isVerified: boolean;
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
  /**
   * The other member of the caller's conversation as D9's header and Report/Block target show
   * them (P-0837): their id always; nickname, main photo and verification only while their
   * profile is readable to the caller (0071's `profiles_read`: not hidden, no block either way,
   * not erased), as the chat list applies it. Null when the caller is not in the conversation.
   */
  other(memberId: string, conversationId: string): Promise<OtherMemberRow | null>;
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
