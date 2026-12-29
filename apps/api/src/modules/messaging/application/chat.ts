import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import {
  signedPhoto,
  type PhotoVariantUrls,
} from '../../member-profile/application/photo-variants';
import type { CursorCodec } from '../../../platform/pagination';
import {
  CHAT_PAGE_SIZE,
  containsPattern,
  previewOf,
  THREAD_PAGE_SIZE,
  watermarkAsked,
} from '../domain/chat';
import {
  signChatPhoto,
  type ChatReader,
  type ChatSigner,
  type MessageRow,
  type ParticipantRow,
  type Position,
  type SignedMedia,
} from './chat-ports';
import { scrubbed } from './scrub';

// `GET /v1/conversations`, `/conversations/search`, `/conversations/{id}/messages` and
// `/conversations/{id}/media` (MOD-08-API-05, P-0449; rules 12 and 24; TRX-255). Every read runs as
// the member, so 0071's participant policies decide what comes back. Nothing here logs a body, a
// preview or a search text (rule 24).

export const READ_RECEIPTS_ENTITLEMENT = 'chat.read_receipts';

export interface ChatCodecs {
  list: CursorCodec;
  search: CursorCodec;
  thread: CursorCodec;
  media: CursorCodec;
}

export interface ChatReadsDeps {
  reader: ChatReader;
  signer: ChatSigner;
  entitlements: EntitlementResolver;
  codecs: ChatCodecs;
  /** `chat.page_size` and `chat.thread_page_size`, read per call (P-1007); else the constants. */
  pageSizes?: { chat?: () => number; thread?: () => number };
}

const position = (codec: CursorCodec, cursor: string | undefined): Position | undefined => {
  const at = codec.decode(cursor);
  return at ? { key: at.key, id: at.id } : undefined;
};

/** Rows fetched one past the page: more exist when the extra row came back. */
const pageOf = <T>(rows: T[], limit: number) => ({
  rows: rows.slice(0, limit),
  more: rows.length > limit,
});

/**
 * The caller's participant state as the contract shows it (the thread, PATCH). `muted` is a
 * boolean on the wire: `muted_until` (possibly 'infinity') never leaves the server.
 */
export const participantView = (participant: ParticipantRow) => ({
  conversation_id: participant.conversationId,
  state: participant.state,
  muted: participant.muted,
  archived: participant.archived,
  send_read_receipts: participant.sendReadReceipts,
  read_only_reason: participant.readOnlyReason,
  unread_count: participant.unreadCount,
  last_read_message_id: participant.lastReadMessageId,
});

/**
 * A stored message as the contract shows it (the thread, the send, `message.new`), with the
 * attachment URLs signed for its viewer (`messageViews`).
 */
export const messageView = (row: MessageRow, urls: ReadonlyMap<string, SignedMedia>) => ({
  id: row.id,
  conversation_id: row.conversationId,
  sender_id: row.senderId,
  kind: row.kind,
  // A deleted message keeps its row with no body.
  body: row.deletedAt ? null : row.body,
  reply_to_id: row.replyToId,
  effect_key: row.effectKey,
  meetup_id: row.meetupId,
  safety_verdict: row.safetyVerdict,
  // P-1032 (TRX-808): always empty, for both members. The rule keys are the filter's internals;
  // the receiver's warning is `safety_verdict`.
  safety_flags: [] as string[],
  attachments: row.attachments.map((a) => ({
    id: a.id,
    media_id: a.mediaId,
    position: a.position,
    url: urls.get(a.mediaId)?.url ?? null,
    // P-0862 (GAP-MOD08-67): when the link lapses, and a voice note's length; null when unsigned.
    url_expires_at: urls.get(a.mediaId)?.expiresAt ?? null,
    duration_ms: urls.get(a.mediaId)?.durationMs ?? null,
  })),
  reactions: row.reactions.map((r) => ({
    message_id: r.messageId,
    user_id: r.userId,
    emoji: r.emoji,
    created_at: r.createdAt,
  })),
  created_at: row.createdAt,
  deleted_at: row.deletedAt,
});

export type MessageView = ReturnType<typeof messageView>;

/** The messages as `viewerId` reads them: every attachment signed in one call. */
export const messageViews = async (
  rows: readonly MessageRow[],
  signer: ChatSigner,
  viewerId: string,
): Promise<MessageView[]> => {
  const urls = await signer.attachments(
    viewerId,
    rows.flatMap((r) => r.attachments.map((a) => a.mediaId)),
  );
  return rows.map((r) => messageView(r, urls));
};

/** P-1106: a signed photo as the chat list and search name it, beside `other_photo_url`. */
const otherPhoto = (signed: {
  url: string | null;
  mediaId: string | null;
  variants: PhotoVariantUrls | null;
}) => ({
  other_photo_url: signed.url,
  other_photo_media_id: signed.mediaId,
  other_photo_variants: signed.variants,
});

export const createChatReads = (deps: ChatReadsDeps) => {
  // P-1106: the other member's main photo with its media id and named sizes, all null when
  // unsignable.
  const photo = (userId: string, mainPhotoMediaId: string | null) =>
    signedPhoto(mainPhotoMediaId, (mediaId) => signChatPhoto(deps.signer, userId, mediaId));

  const chatPage = () => deps.pageSizes?.chat?.() ?? CHAT_PAGE_SIZE;
  const threadPage = () => deps.pageSizes?.thread?.() ?? THREAD_PAGE_SIZE;

  return {
    /** D8: closed, hidden and archived conversations are left out (the view). */
    async list(memberId: string, cursor: string | undefined) {
      const after = position(deps.codecs.list, cursor);
      const size = chatPage();
      const { rows, more } = pageOf(await deps.reader.list(memberId, after, size + 1), size);
      const last = rows.at(-1);
      return {
        items: await Promise.all(
          rows.map(async (r) => ({
            conversation_id: r.conversationId,
            kind: r.kind,
            match_id: r.matchId,
            state: r.state,
            other_user_id: r.otherUserId,
            other_nickname: r.otherNickname,
            ...otherPhoto(await photo(r.otherUserId, r.otherPhotoMediaId)),
            last_message_at: r.lastMessageAt,
            last_message_preview: r.lastMessagePreview,
            unread_count: r.unreadCount,
            holds_slot: r.holdsSlot,
            muted: r.muted,
            read_only_reason: r.readOnlyReason,
          })),
        ),
        next_cursor:
          more && last
            ? deps.codecs.list.encode({
                key: last.sortKey,
                id: last.conversationId,
                toward: 'next',
              })
            : null,
        has_more: more,
      };
    },

    /**
     * D8 and D10: the other member's nickname and message bodies, in the caller's own conversations
     * or the one asked (404 when they are not in it). GAP-MOD08-24: a body search scans the
     * caller's own threads, newest first, with no text index.
     */
    async search(
      memberId: string,
      input: { q: string; conversation_id?: string | undefined; cursor?: string | undefined },
    ) {
      const after = position(deps.codecs.search, input.cursor);
      const size = chatPage();
      // Rule 24: the pattern is a query parameter; a failure must not log it.
      const found = await scrubbed('chat search', () =>
        deps.reader.search(memberId, {
          pattern: containsPattern(input.q),
          ...(input.conversation_id ? { conversationId: input.conversation_id } : {}),
          ...(after ? { after } : {}),
          limit: size + 1,
        }),
      );
      if (found === null) throw new ProblemError('not_found');
      const { rows, more } = pageOf(found, size);
      const last = rows.at(-1);
      return {
        items: await Promise.all(
          rows.map(async (r) => ({
            conversation_id: r.conversationId,
            other_user_id: r.otherUserId,
            other_nickname: r.otherNickname,
            ...otherPhoto(await photo(r.otherUserId, r.otherPhotoMediaId)),
            matched: r.matched,
            message_id: r.messageId,
            message_preview: previewOf(r.messageBody),
            message_created_at: r.messageCreatedAt,
          })),
        ),
        next_cursor:
          more && last
            ? deps.codecs.search.encode({ key: last.sortKey, id: last.sortId, toward: 'next' })
            : null,
        has_more: more,
      };
    },

    /**
     * D9: newest first with attachments and reactions; the caller's participant state; the other
     * member's read position only for a viewer with `chat.read_receipts`, outside a request, and
     * when the other member sends receipts (rule 12). 404 unless a participant.
     */
    async thread(memberId: string, conversationId: string, before: string | undefined) {
      const participant = await deps.reader.participant(memberId, conversationId);
      if (!participant) throw new ProblemError('not_found');
      const at = position(deps.codecs.thread, before);
      const size = threadPage();
      const { rows, more } = pageOf(
        await deps.reader.thread(memberId, conversationId, at, size + 1),
        size,
      );
      const viewerReceipts =
        (await deps.entitlements.resolve(memberId))?.entitlements[READ_RECEIPTS_ENTITLEMENT] ===
        true;
      const mark = watermarkAsked(viewerReceipts, participant.state)
        ? await deps.reader.watermark(memberId, conversationId)
        : null;
      const last = rows.at(-1);
      const other = await deps.reader.other(memberId, conversationId);
      return {
        participant: participantView(participant),
        // P-0837 (GAP-MOD08-64): D10's Unmatch target.
        match_id: other?.matchId ?? null,
        // P-0837 (GAP-MOD08-63): D9's header and Report/Block target.
        other: other
          ? await (async () => {
              const signed = await photo(other.userId, other.mainPhotoMediaId);
              return {
                user_id: other.userId,
                nickname: other.nickname,
                photo_url: signed.url,
                photo_media_id: signed.mediaId,
                photo_variants: signed.variants,
                is_verified: other.isVerified,
              };
            })()
          : null,
        items: await messageViews(rows, deps.signer, memberId),
        next_before:
          more && last
            ? deps.codecs.thread.encode({ key: last.cursorKey, id: last.id, toward: 'next' })
            : null,
        read_watermark: mark
          ? {
              user_id: mark.userId,
              last_read_message_id: mark.lastReadMessageId,
              last_read_at: mark.lastReadAt,
            }
          : null,
      };
    },

    /** D10: the conversation's attachments, newest first. 404 unless a participant. */
    async media(memberId: string, conversationId: string, cursor: string | undefined) {
      if (!(await deps.reader.participant(memberId, conversationId))) {
        throw new ProblemError('not_found');
      }
      const after = position(deps.codecs.media, cursor);
      const size = chatPage();
      const { rows, more } = pageOf(
        await deps.reader.media(memberId, conversationId, after, size + 1),
        size,
      );
      const last = rows.at(-1);
      const urls = await deps.signer.attachments(
        memberId,
        rows.map((r) => r.mediaId),
      );
      return {
        items: await Promise.all(
          rows.map((r) => ({
            id: r.id,
            media_id: r.mediaId,
            position: r.position,
            url: urls.get(r.mediaId)?.url ?? null,
            url_expires_at: urls.get(r.mediaId)?.expiresAt ?? null,
            duration_ms: urls.get(r.mediaId)?.durationMs ?? null,
            message_id: r.messageId,
            kind: r.kind,
            created_at: r.createdAt,
          })),
        ),
        next_cursor:
          more && last
            ? deps.codecs.media.encode({ key: last.cursorKey, id: last.id, toward: 'next' })
            : null,
        has_more: more,
      };
    },
  };
};

export type ChatReads = ReturnType<typeof createChatReads>;
