import type { BlockSurface } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { CursorCodec } from '../../../platform/pagination/cursor';
import { blockView, pageOf, REMATCH_HOURS, setting, UNDO_SECONDS } from '../domain/blocks';
import type { AnnounceClosed, BlockPhotoSigner, BlockStore } from './ports';

// `POST /v1/blocks`, `DELETE /v1/blocks/{id}` and `GET /v1/me/blocked` (MOD-09-API-03, P-0484,
// TRX-277; plan §4.3 rules 9–12, TRX-004). A block hides the pair at once; the irreversible close
// (match blocked, conversations closed) is finalize_block()'s, after `undo_until`: by the worker's
// deferred close (MOD-09-WRK-02), or by an unblock from the list, which finalizes first. The member
// blocked is never told (rule 12): a closed conversation reaches them as `unmatched`.

export interface BlockServiceDeps {
  store: BlockStore;
  /** MOD-08's announceClosed: best effort, after the commit. */
  announce: AnnounceClosed;
  /**
   * P-1365: MOD-13's `meetup.updated` (`cancelled`) for each date the finalize cancelled, after the
   * commit, to whoever can still read it (its creator; never the other member of a blocked pair).
   * Absent, no frame goes; a failure never fails the request.
   */
  meetupCancelled?: (actorId: string, meetupId: string) => Promise<void>;
  /** `block.undo_seconds` and `block.rematch_hours` from remote config, read per request. */
  config: { undoSeconds(): unknown; rematchHours(): unknown };
  /** Without one, the blocked list carries no photo URL. */
  signer?: BlockPhotoSigner;
  codec: CursorCodec;
  logger: Logger;
}

export const createBlockService = (deps: BlockServiceDeps) => {
  const announceAll = async (
    closed: { id: string; userA: string; userB: string }[],
    actorId: string,
  ) => {
    for (const conversation of closed) await deps.announce(conversation, 'blocked', actorId);
  };

  return {
    /** H4: 201 for a new block, 200 with the live block on a repeat. */
    async block(memberId: string, body: { blocked_user_id: string; surface: BlockSurface }) {
      const outcome = await deps.store.block({
        actorId: memberId,
        targetId: body.blocked_user_id,
        surface: body.surface,
        undoSeconds: setting(deps.config.undoSeconds(), UNDO_SECONDS),
      });
      if (!outcome.ok) {
        if (outcome.refusal === 'self') {
          throw new ProblemError('validation', {
            errors: [
              { path: 'blocked_user_id', code: 'self', message: 'You cannot block yourself' },
            ],
          });
        }
        if (outcome.refusal === 'not_found') throw new ProblemError('not_found');
        // Bounds are checked by the schema and setting(); reaching here is a server fault.
        throw new Error('block_member refused its arguments');
      }
      await announceAll(outcome.closed, memberId);
      return { created: outcome.created, block: blockView(outcome) };
    },

    /** H4 Undo and H5 unblock: the caller's own block only; a repeat is a no-op. */
    async unblock(memberId: string, blockId: string): Promise<void> {
      const outcome = await deps.store.unblock({
        actorId: memberId,
        blockId,
        rematchHours: setting(deps.config.rematchHours(), REMATCH_HOURS),
      });
      if (!outcome.ok) {
        if (outcome.refusal === 'not_found') throw new ProblemError('not_found');
        throw new Error('unblock_member refused its arguments');
      }
      await announceAll(outcome.closed, memberId);
      for (const meetupId of outcome.cancelledMeetups) {
        try {
          await deps.meetupCancelled?.(memberId, meetupId);
        } catch {
          // Best effort (P-1365): a frame never fails the request.
        }
      }
    },

    /** H5: the caller's live blocks, newest first. */
    async list(memberId: string, query: { limit: number; cursor?: string | undefined }) {
      const at = deps.codec.decode(query.cursor);
      const { rows, more } = pageOf(
        await deps.store.list({
          actorId: memberId,
          cursor: at ? { createdKey: at.key, blockId: at.id } : null,
          limit: query.limit + 1,
        }),
        query.limit,
      );
      const items = await Promise.all(
        rows.map(async (row) => {
          const signed =
            deps.signer && row.mainPhotoMediaId
              ? await deps.signer
                  .sign({
                    variants: row.mainPhotoVariants,
                    userId: row.userId,
                    mediaId: row.mainPhotoMediaId,
                    audience: 'member',
                  })
                  .catch((error: unknown) => {
                    deps.logger.warn('blocked list photo not signed', {
                      error: error instanceof Error ? error.name : 'unknown',
                    });
                    return null;
                  })
              : null;
          return {
            block_id: row.blockId,
            user_id: row.userId,
            nickname: row.nickname,
            photo_url: signed?.url ?? null,
            photo_url_expires_at: signed?.expires_at ?? null,
            blocked_at: row.createdAt,
            undo_until: row.undoUntil,
          };
        }),
      );
      const last = rows.at(-1);
      return {
        items,
        next_cursor:
          more && last
            ? deps.codec.encode({
                key: last.cursor.createdKey,
                id: last.cursor.blockId,
                toward: 'next',
              })
            : null,
        prev_cursor: null,
        has_more: more,
      };
    },
  };
};
export type BlockService = ReturnType<typeof createBlockService>;
