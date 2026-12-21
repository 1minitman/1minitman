import { BLOCK_SURFACES, BlockSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * MOD-09's member calls (P-0747, TRX-524). Blocking is instant and silent (rule 9) and online only:
 * it is never queued (block is not an outbox action), so a screen offers it only with a
 * connection. Undo is `DELETE /v1/blocks/{id}` before `undo_until` (`block.undo_seconds`).
 */

export type Block = z.infer<typeof BlockSchema>;
export type BlockSurface = (typeof BLOCK_SURFACES)[number];

type Call = (
  path: string,
  init?: { body?: unknown; params?: { path?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface SafetyClient {
  POST: Call;
  DELETE: Call;
}

export interface BlockCalls {
  /** `POST /v1/blocks`: 201 a new block, 200 the live one when the pair is already blocked. */
  block: (userId: string, surface: BlockSurface) => Promise<Block>;
  /** `DELETE /v1/blocks/{id}`: an Undo before `undo_until`, an unblock after. */
  unblock: (blockId: string) => Promise<void>;
}

export const createBlockCalls = (client: SafetyClient): BlockCalls => ({
  block: async (userId, surface) =>
    parseResponse(
      BlockSchema,
      (await client.POST('/v1/blocks', { body: { blocked_user_id: userId, surface } })).data,
    ),
  unblock: async (blockId) => {
    await client.DELETE('/v1/blocks/{id}', { params: { path: { id: blockId } } });
  },
});

export const blockCalls = createBlockCalls(api as unknown as SafetyClient);

/** A surface a caller named, when it is one the API knows; otherwise null. */
export const blockSurfaceOf = (value: unknown): BlockSurface | null =>
  typeof value === 'string' && (BLOCK_SURFACES as readonly string[]).includes(value)
    ? (value as BlockSurface)
    : null;
