import { createHash } from 'node:crypto';

// The chat send's rules (MOD-08-API-06, P-0450; rules 14, 15 and 24; TRX-257).

/** `chat.message_max_chars` when unset (the database ceiling). */
export const MESSAGE_MAX_CHARS_DEFAULT = 2000;
/** `chat.early_message_count` when unset (PLACEHOLDER, GAP-MOD08-28). */
export const EARLY_MESSAGE_COUNT_DEFAULT = 20;

/** Characters as a member counts them (code points), as the database's char_length. */
export const charCount = (text: string): number => Array.from(text).length;

/**
 * Rule 14: a message in a conversation with fewer than `chat.early_message_count` messages is an
 * early-chat message (the money and move-app rules); after that, the general message rules.
 */
export const abuseSurfaceFor = (messageCount: number, earlyCount: number) =>
  messageCount < earlyCount ? ('message_early' as const) : ('message' as const);

/**
 * The abuse surface of a message in its context, text or voice alike (rule 14; P-0804, ruled by
 * the coordinator 21 Dec 2026: voice is moderated exactly as text in the same place). An intro
 * message is an early chat (GAP-MOD08-21); a chat message by the conversation's count.
 */
export const messageSurface = (
  context: { intro: true } | { messageCount: number; earlyCount: number },
) =>
  'intro' in context
    ? ('message_early' as const)
    : abuseSurfaceFor(context.messageCount, context.earlyCount);

/**
 * Rule 15: the failure row keeps a SHA-256 of the body, never the body. Unsalted: no server key
 * exists for an HMAC (GAP-MOD08-29).
 */
export const bodyHash = (body: string | undefined): Uint8Array | null =>
  body === undefined ? null : new Uint8Array(createHash('sha256').update(body, 'utf8').digest());

/** A remote_config value as a positive whole number, else the fallback. */
export const positiveInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
