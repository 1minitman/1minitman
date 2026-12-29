import { SanctionsLadderWriteSchema, type SanctionsLadder } from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import {
  isSanctionCategory,
  LADDER_KEY,
  parseStoredLadder,
  suggestStep,
  type LadderSuggestion,
} from '../domain/ladder';

// The sanctions ladder in PostgreSQL (MOD-09-API-08, P-0494; rules 26–27; TRX-284). It lives in
// `remote_config` under `safety.sanctions_ladder`, governed by `sanctions.manage`; it changes only
// through the approval engine (`sanctions.ladder.update`), never directly.

/** The audited verb of a ladder change: `.request` when asked, the bare verb when executed. */
export const LADDER_ACTION = 'sanctions.ladder.update';
export const LADDER_PERMISSION = 'sanctions.manage';

const readValue = async (tx: Tx | Database['db'], lock: boolean): Promise<unknown> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = ${LADDER_KEY} ${lock ? sql`FOR UPDATE` : sql``}`);
  return row?.value;
};

/** The ladder as served, or 503 when the stored value is missing or does not parse. */
export const readLadder = async (
  tx: Tx | Database['db'],
  options: { lock?: boolean } = {},
): Promise<SanctionsLadder> => {
  const ladder = parseStoredLadder(await readValue(tx, options.lock ?? false));
  if (!ladder) {
    throw new ProblemError('dependency_unavailable', {
      detail: 'The stored sanctions ladder cannot be read.',
    });
  }
  return ladder;
};

/**
 * P-1204 (GAP-MOD09-93): the ladder change waiting for a second admin, if any: the newest
 * pending `sanctions.ladder.update` not past its expiry (an expired one can no longer be approved).
 */
export const pendingLadderChange = async (tx: Tx | Database['db']): Promise<string | null> => {
  const [row] = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM admin_approvals
     WHERE target_type = 'remote_config' AND target_id = ${LADDER_KEY} AND action = ${LADDER_ACTION}
       AND status = 'pending' AND expires_at > now()
     ORDER BY requested_at DESC LIMIT 1`);
  return row?.id ?? null;
};

/**
 * The member's earlier sanctions in a category (rule 26): `moderation_actions` that warn,
 * restrict, suspend or ban, whose reason is a `sanction` reason of the category, inside the
 * category's look-back (null: all time), less those a later row reverses (an overturn).
 */
export const priorSanctions = async (
  tx: Tx,
  memberId: string,
  category: string,
  lookbackDays: number | null,
): Promise<number> => {
  const [row] = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
      FROM moderation_actions m
      JOIN decision_reasons d ON d.domain = 'sanction' AND d.code = m.reason_code
     WHERE m.target_user_id = ${memberId}::uuid
       AND m.action IN ('warn', 'restrict', 'suspend', 'ban')
       AND d.category = ${category}
       ${lookbackDays === null ? sql`` : sql`AND m.created_at > now() - make_interval(days => ${lookbackDays})`}
       AND NOT EXISTS (SELECT 1 FROM moderation_actions r WHERE r.reverses_action_id = m.id)`);
  return row?.n ?? 0;
};

/**
 * Rule 26: what the ladder suggests for this member and reason, or null when the reason has no
 * ladder category or the category has no steps.
 */
export const suggestLadderStep = async (
  tx: Tx,
  memberId: string,
  reasonCode: string,
): Promise<LadderSuggestion | null> => {
  const [reason] = await tx.execute<{ category: string | null }>(sql`
    SELECT category FROM decision_reasons WHERE domain = 'sanction' AND code = ${reasonCode}`);
  const category = reason?.category ?? null;
  if (!isSanctionCategory(category)) return null;
  const ladder = await readLadder(tx);
  const prior = await priorSanctions(
    tx,
    memberId,
    category,
    ladder.categories[category].lookback_days,
  );
  return suggestStep(ladder, category, prior);
};

type LadderChange = { ladder: SanctionsLadder };

/**
 * The approval executor of a ladder change (rule 27). The change is validated when asked and
 * again from the stored payload; `current` is the ladder version, so an approval asked against a
 * version that has moved on is refused. Executed, the ladder is stored alone (the seed's
 * documentation members go) with its version one higher.
 */
export const ladderExecutor: ApprovalExecutor<LadderChange> = {
  action: LADDER_ACTION,
  permissionKey: LADDER_PERMISSION,
  targetType: 'remote_config',
  parse: (change) => {
    const ladder = SanctionsLadderWriteSchema.safeParse((change as { ladder?: unknown })?.ladder);
    return ladder.success ? { ladder: ladder.data } : null;
  },
  async current(tx, key) {
    if (key !== LADDER_KEY) return null;
    const ladder = parseStoredLadder(await readValue(tx, true));
    return ladder ? { version: ladder.version } : null;
  },
  async check(_tx, key) {
    return key === LADDER_KEY
      ? null
      : { code: 'illegal_state', details: { detail: 'Only the sanctions ladder changes here.' } };
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await readLadder(tx, { lock: true });
    const after: SanctionsLadder = { ...change.ladder, version: before.version + 1 };
    await tx.execute(sql`
      UPDATE remote_config
         SET value = ${JSON.stringify(after)}::jsonb, version = version + 1,
             approval_id = ${approvalId}::uuid, updated_by = ${requestedBy}::uuid
       WHERE key = ${targetId}`);
    return {
      before: { version: before.version },
      after: { version: after.version },
      plain: ['version'],
    };
  },
};

/** Registers the ladder executor with the MOD-01 engine (start-up). */
export const registerLadderExecutor = (registry: ApprovalRegistry): void => {
  registry.register(ladderExecutor);
};
