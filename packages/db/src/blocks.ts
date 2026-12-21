import { sql } from 'drizzle-orm';
import { MessagingGuardError } from './messaging';
import type { BlockSurface } from './schema/safety';
import type { Tx } from './transactions';

// Blocks (MOD-09-API-03, P-0484, TRX-277; migration 0099): typed wrappers of block_member(),
// unblock_member(), list_my_blocks() and finalize_block(). Each runs in the caller's transaction,
// so a report filed with "Block and report" (MOD-09-API-04) blocks in the same transaction. A
// refusal is returned by name; the 0007 actor guard throws MessagingGuardError; anything else is
// thrown as it came.

const pgError = (error: unknown): { code: string; message: string } | null => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, message: typeof message === 'string' ? message : '' };
    }
  }
  return null;
};

const named = <R extends string>(error: unknown, names: Record<string, R>): R => {
  const pg = pgError(error);
  if (pg?.code === '42501' && pg.message === 'actor mismatch')
    throw new MessagingGuardError('actor_mismatch', { cause: error });
  if (pg?.code === '42501' && pg.message === 'member context required')
    throw new MessagingGuardError('member_context_required', { cause: error });
  const refusal = pg ? names[`${pg.code} ${pg.message}`] : undefined;
  if (refusal === undefined) throw error;
  return refusal;
};

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();

/** `blocks.surface`: the model's list, held to the live CHECK by safety-models.test.ts. */
export type { BlockSurface };

export interface BlockMemberInput {
  /** The member blocking: the access token's subject, never a request value. */
  actorId: string;
  targetId: string;
  surface: BlockSurface;
  /** `block.undo_seconds` (0–3600), read by the caller from remote config. */
  undoSeconds: number;
}

export type BlockMemberRefusal =
  /** The actor blocking themselves (22023). */
  | 'self'
  /** No such member, or deleted (P0002): one answer whether or not the member exists. */
  | 'not_found'
  /** A surface or undo window outside its bounds (22023). */
  | 'invalid';

export type BlockMemberResult =
  | {
      ok: true;
      blockId: string;
      undoUntil: string;
      /** False when the pair was already blocked by the actor: the live block is returned. */
      created: boolean;
      /** The pair's conversations not closed, to hide or close through closeConversation(). */
      conversationIds: string[];
    }
  | { ok: false; refusal: BlockMemberRefusal };

/** `block_member()`: the block, once per live pair (H4). */
export const blockMember = async (tx: Tx, input: BlockMemberInput): Promise<BlockMemberResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_block_id: string;
        o_undo_until: unknown;
        o_created: boolean;
        o_conversation_ids: string[] | string;
      }>(
        sql`SELECT o_block_id::text, o_undo_until, o_created, o_conversation_ids::text[]
              FROM block_member(${input.actorId}::uuid, ${input.targetId}::uuid, ${input.surface},
                                ${input.undoSeconds}::int)`,
      ),
    );
    const row = rows[0]!;
    return {
      ok: true,
      blockId: row.o_block_id,
      undoUntil: iso(row.o_undo_until),
      created: row.o_created,
      conversationIds: uuidArray(row.o_conversation_ids),
    };
  } catch (error) {
    return {
      ok: false,
      refusal: named(error, {
        '22023 self': 'self',
        '22023 bad surface': 'invalid',
        '22023 bad undo seconds': 'invalid',
        'P0002 not found': 'not_found',
      }),
    };
  }
};

/** A `uuid[]` read as `text[]`: an array, or Postgres's `{a,b}` text when the driver gives one. */
const uuidArray = (value: string[] | string | null): string[] => {
  if (Array.isArray(value)) return value;
  if (!value || value === '{}') return [];
  return value.slice(1, -1).split(',');
};

export interface UnblockMemberInput {
  actorId: string;
  blockId: string;
  /** `block.rematch_hours` (0–8760), read by the caller from remote config. */
  rematchHours: number;
}

export type UnblockVia = 'undo_toast' | 'blocked_list';

export type UnblockMemberResult =
  | {
      ok: true;
      /** False on a repeat: the block had already ended. */
      changed: boolean;
      via: UnblockVia;
      userA: string;
      userB: string;
      /** The pair's conversations still open afterwards (the Undo path unhides them). */
      conversationIds: string[];
    }
  | { ok: false; refusal: 'not_found' | 'invalid' };

/**
 * `unblock_member()`: inside the undo window an Undo (`undo_toast`, no cooldown); after it an
 * unblock from the list (`blocked_list`): finalize_block() first, then the cooldown both ways.
 */
export const unblockMember = async (
  tx: Tx,
  input: UnblockMemberInput,
): Promise<UnblockMemberResult> => {
  try {
    const rows = await tx.transaction((savepoint) =>
      savepoint.execute<{
        o_changed: boolean;
        o_via: UnblockVia;
        o_user_a: string;
        o_user_b: string;
        o_conversation_ids: string[] | string;
      }>(
        sql`SELECT o_changed, o_via, o_user_a::text, o_user_b::text, o_conversation_ids::text[]
              FROM unblock_member(${input.actorId}::uuid, ${input.blockId}::uuid,
                                  ${input.rematchHours}::int)`,
      ),
    );
    const row = rows[0]!;
    return {
      ok: true,
      changed: row.o_changed,
      via: row.o_via,
      userA: row.o_user_a,
      userB: row.o_user_b,
      conversationIds: uuidArray(row.o_conversation_ids),
    };
  } catch (error) {
    return {
      ok: false,
      refusal: named(error, {
        'P0002 not found': 'not_found',
        '22023 bad rematch hours': 'invalid',
      }),
    };
  }
};

export interface BlockedMemberRow {
  blockId: string;
  userId: string;
  createdAt: string;
  /** This row as a keyset position, for the next page's cursor. */
  cursor: BlockedListCursor;
  undoUntil: string;
  /** Null for a member deleted since the block. */
  nickname: string | null;
  /** The active main photo; null when there is none, or the member was deleted since. */
  mainPhotoMediaId: string | null;
  mainPhotoVariants: unknown;
}

/** A keyset position: the last row of the previous page. */
export interface BlockedListCursor {
  /**
   * `created_at` as whole microseconds since the epoch, as text (the house keyset key, see
   * keyset.ts): a JavaScript Date keeps only milliseconds and would skip or repeat rows.
   */
  createdKey: string;
  blockId: string;
}

const fromMicros = (key: string) =>
  sql`(timestamptz 'epoch' + (${key}::bigint / 1000000) * interval '1 second' + (${key}::bigint % 1000000) * interval '1 microsecond')`;

/** `list_my_blocks()`: the actor's live blocks, newest first (H5). */
export const listMyBlocks = async (
  tx: Tx,
  input: { actorId: string; cursor: BlockedListCursor | null; limit: number },
): Promise<BlockedMemberRow[]> => {
  const rows = await tx.execute<{
    o_block_id: string;
    o_user_id: string;
    o_created_at: unknown;
    created_key: string;
    o_undo_until: unknown;
    o_nickname: string | null;
    o_main_photo_media_id: string | null;
    o_main_photo_variants: unknown;
  }>(
    sql`SELECT o_block_id::text, o_user_id::text, o_created_at, ((extract(epoch from o_created_at) * 1000000)::bigint)::text AS created_key,
               o_undo_until, o_nickname,
               o_main_photo_media_id::text, o_main_photo_variants
          FROM list_my_blocks(${input.actorId}::uuid,
                              ${input.cursor ? fromMicros(input.cursor.createdKey) : sql`NULL::timestamptz`},
                              ${input.cursor?.blockId ?? null}::uuid, ${input.limit}::int)`,
  );
  return rows.map((row) => ({
    blockId: row.o_block_id,
    userId: row.o_user_id,
    createdAt: iso(row.o_created_at),
    cursor: { createdKey: row.created_key, blockId: row.o_block_id },
    undoUntil: iso(row.o_undo_until),
    nickname: row.o_nickname,
    mainPhotoMediaId: row.o_main_photo_media_id,
    mainPhotoVariants: row.o_main_photo_variants,
  }));
};

/** What `finalizeBlock` did: the conversations it closed and the pair (blocker, blocked). */
export interface FinalizedBlock {
  matchBlocked: boolean;
  closed: number;
  conversationIds: string[];
  /** Null when there is no such block. */
  blockerId: string | null;
  blockedId: string | null;
}

/**
 * `finalize_block()` (migrations 0099, 0106): the irreversible effects of a block (match blocked,
 * conversations closed), and the only place they happen; it sets `blocks.finalized_at`. A no-op
 * inside the undo window, after an unblock, and once finalized. The worker's deferred close
 * (`blocks.finalize`, MOD-09-WRK-02) calls this and announces `conversationIds` after its commit;
 * app_worker only.
 */
export const finalizeBlock = async (tx: Tx, blockId: string): Promise<FinalizedBlock> => {
  const rows = await tx.execute<{
    o_match_blocked: boolean;
    o_closed: number;
    o_conversation_ids: string[] | null;
    o_blocker: string | null;
    o_blocked: string | null;
  }>(
    sql`SELECT o_match_blocked, o_closed, o_conversation_ids::text[] AS o_conversation_ids,
               o_blocker::text AS o_blocker, o_blocked::text AS o_blocked
          FROM finalize_block(${blockId}::uuid)`,
  );
  const row = rows[0]!;
  return {
    matchBlocked: row.o_match_blocked,
    closed: Number(row.o_closed),
    conversationIds: row.o_conversation_ids ?? [],
    blockerId: row.o_blocker,
    blockedId: row.o_blocked,
  };
};
