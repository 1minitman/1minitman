import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PendingActionReplayer, PendingActionToReplay } from '../application/pending-replay';
import { SERVER_REPLAY_KINDS } from '../domain/pending-replay';

// Runs a verified member's open server-side pending actions once (MOD-06-API-08, P-0417, TRX-229).
// Called after the approval commits (MOD-06-API-07) and again on `GET /v1/badge` and
// `GET /v1/badge/status` (coordinator, 12 Dec 2026), so an approval followed by a crash still
// replays. Each action: locked (`SKIP LOCKED`, so two callers never run it at once), its replayer
// called with the action's id as the idempotency key, then completed in the same transaction. A crash
// after the replayer and before the commit leaves it open; the retry gets the first outcome back.
// A kind with no replayer yet stays open until one is registered or the row expires (30 days).

export interface PendingReplay {
  /** Replays what can be replayed; never throws (a failed action stays open). */
  replay(memberId: string): Promise<{ replayed: number; failed: number }>;
}

type Row = {
  id: string;
  kind: string;
  target_user_id: string | null;
  target_ref: string | null;
};

export const postgresPendingReplay = (
  database: Database,
  replayers: readonly PendingActionReplayer[],
  onError: (error: unknown, actionId: string) => void = () => undefined,
): PendingReplay => {
  const byKind = new Map<string, PendingActionReplayer>();
  for (const replayer of replayers) {
    for (const kind of replayer.kinds) {
      if (SERVER_REPLAY_KINDS.has(kind)) byKind.set(kind, replayer);
    }
  }
  const kinds = [...byKind.keys()];
  return {
    replay: async (memberId) => {
      let replayed = 0;
      let failed = 0;
      if (kinds.length === 0) return { replayed, failed };
      // P-1411 (TRX-1186): each replay writes on this transaction, in a savepoint of its own, so a
      // failed one rolls back alone and no replay takes a second connection of the pool; its
      // after-commit effects run once this transaction has committed.
      const effects: (() => Promise<void>)[] = [];
      try {
        await withMemberTx(database, memberId, async (tx) => {
          const rows = await tx.execute<Row>(sql`
            SELECT pa.id::text AS id, pa.kind, pa.target_user_id::text AS target_user_id,
                   pa.target_ref::text AS target_ref
              FROM pending_actions pa JOIN users u ON u.id = pa.user_id
             WHERE pa.user_id = ${memberId}::uuid AND u.is_verified AND pa.gate = 'black_badge'
               AND pa.completed_at IS NULL AND pa.expires_at > now()
               AND pa.kind = ANY(${`{${kinds.join(',')}}`}::text[])
             ORDER BY pa.created_at
               FOR UPDATE OF pa SKIP LOCKED`);
          for (const row of rows) {
            const action: PendingActionToReplay = {
              id: row.id,
              memberId,
              kind: row.kind,
              targetUserId: row.target_user_id,
              targetRef: row.target_ref,
            };
            const mine: (() => Promise<void>)[] = [];
            try {
              await tx.transaction(async (savepoint) => {
                await byKind.get(row.kind)!.replay(action, {
                  idempotencyKey: row.id,
                  on: { tx: savepoint, afterCommit: (effect) => mine.push(effect) },
                });
                await savepoint.execute(sql`
                  UPDATE pending_actions SET completed_at = now() WHERE id = ${row.id}::uuid`);
              });
              effects.push(...mine);
              replayed += 1;
            } catch (error) {
              failed += 1;
              onError(error, row.id);
            }
          }
        });
      } catch (error) {
        onError(error, '');
        // Nothing committed: every replay of this pass rolled back with the transaction.
        return { replayed: 0, failed: failed + 1 };
      }
      for (const effect of effects) {
        try {
          await effect();
        } catch (error) {
          // Committed already: a cache or a frame that fails changes nothing stored.
          onError(error, '');
        }
      }
      return { replayed, failed };
    },
  };
};
