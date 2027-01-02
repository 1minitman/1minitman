import { recordReaction, undoReaction, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { PairMatch, ReactionStore } from '../application/ports';
import { memberLocalDay } from './member-local-day';

// The reaction service's store on PostgreSQL (MOD-07-API-04): the DB-01 wrappers, plus the reads
// the answer and the events need. Everything runs as the member API login with `app.user_id` set.

export const postgresReactionStore = (database: Database): ReactionStore => ({
  inMemberTx: (memberId, fn) => withMemberTx(database, memberId, fn),
  localDay: memberLocalDay,
  async isReplay(tx, actorId, clientReactionId) {
    const rows = await tx.execute(sql`
      SELECT 1 FROM reactions
       WHERE actor_id = ${actorId}::uuid AND client_reaction_id = ${clientReactionId}::uuid`);
    return rows.length > 0;
  },
  async lockPairMatch(tx, actorId, targetId) {
    // The key `record_reaction()` (migration 0007) locks the pair with: same transaction, so the
    // function's own call is granted at once.
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(
        LEAST(${actorId}::uuid, ${targetId}::uuid)::text || ':' ||
        GREATEST(${actorId}::uuid, ${targetId}::uuid)::text, 0))`);
    const [row] = await tx.execute<{ id: string; kind: PairMatch['kind'] }>(sql`
      SELECT id::text AS id, kind::text AS kind FROM matches
       WHERE user_a = LEAST(${actorId}::uuid, ${targetId}::uuid)
         AND user_b = GREATEST(${actorId}::uuid, ${targetId}::uuid)
         AND status = 'active'`);
    return row ?? null;
  },
  async actorPaused(tx, actorId) {
    const [row] = await tx.execute<{ paused: boolean }>(sql`
      SELECT paused_at IS NOT NULL AS paused FROM profiles WHERE user_id = ${actorId}::uuid`);
    return row?.paused === true;
  },
  async targetAvailable(tx, actorId, targetId) {
    const [row] = await tx.execute<{ available: boolean }>(sql`
      SELECT u.status = 'active'
             AND (EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = u.id AND NOT p.is_hidden
                                   AND p.paused_at IS NULL)
                  OR is_blocked_pair(${actorId}::uuid, u.id)) AS available
        FROM users u WHERE u.id = ${targetId}::uuid`);
    return row?.available === true;
  },
  record: recordReaction,
  undo: undoReaction,
  async undoUntil(tx, reactionId) {
    const [row] = await tx.execute<{ undo_until: string | null }>(sql`
      SELECT to_json(undo_until) #>> '{}' AS undo_until FROM reactions WHERE id = ${reactionId}::uuid`);
    return row?.undo_until ? new Date(row.undo_until) : null;
  },
  async introWindow(tx, matchId) {
    const [row] = await tx.execute<{ at: string; hours_left: number }>(sql`
      SELECT to_json(intro_expires_at) #>> '{}' AS at,
             greatest(ceil(extract(epoch FROM intro_expires_at - now()) / 3600), 0)::int AS hours_left
        FROM matches WHERE id = ${matchId}::uuid`);
    if (!row) throw new Error('the match just made is not readable');
    return { expiresAt: new Date(row.at), hoursLeft: Number(row.hours_left) };
  },
  async nickname(tx, memberId) {
    // P-1030 (TRX-806): N03 names the match by nickname, never by the legal first name.
    const [row] = await tx.execute<{ nickname: string }>(sql`
      SELECT nickname FROM profiles WHERE user_id = ${memberId}::uuid`);
    if (!row) throw new Error('a member of the match is not readable');
    return row.nickname;
  },
  async hasEntitlement(tx, memberId, key) {
    const [row] = await tx.execute<{ allowed: boolean | null }>(sql`
      SELECT (entitlements -> ${key}) = 'true'::jsonb AS allowed
        FROM v_member_entitlements WHERE user_id = ${memberId}::uuid`);
    return row?.allowed === true;
  },
});
