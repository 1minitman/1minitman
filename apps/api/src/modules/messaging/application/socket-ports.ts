// Ports of the chat WebSocket events (MOD-08-API-10, P-0454; TRX-265).

/** The typing line's Redis key lives this long (contract: `typing:{conversation}:{user}`, 6 s). */
export const TYPING_TTL_SECONDS = 6;

export interface TypingStore {
  /**
   * The other member, when typing may be shown to them: the member takes part, the conversation is
   * open (so not a request, closed or read-only) and the pair is not blocked. Null otherwise.
   */
  typingPeer(memberId: string, conversationId: string): Promise<string | null>;
  /** Sets the 6-second key; true when it was not set before (a new typing line). */
  start(conversationId: string, memberId: string): Promise<boolean>;
  /** Removes the key; true when it was set. */
  stop(conversationId: string, memberId: string): Promise<boolean>;
}

/** The member's stored `users.locale` (the abuse rules' locale over the socket). */
export type LocaleOf = (memberId: string) => Promise<string>;

/** One counted hit of `chat.typing` for the member: false when over the limit (drop the frame). */
export type TypingAllowance = (memberId: string) => Promise<boolean>;
