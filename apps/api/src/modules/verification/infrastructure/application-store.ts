import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { effectiveSteps, withStep, type BadgeStep } from '../domain/steps';

// The Black Badge application in PostgreSQL (MOD-06-API-02, P-0410, TRX-221; plan §4.3 rules 3–4;
// TRX-220). Every helper runs inside the caller's member transaction, so a step's own write and its
// tracking commit together. The step endpoints of MOD-06-API-03, -04 and -05 call them:
// `ensureDraft`, then the step's write, then `markStepDone`, then `readApplicationView`.

/** TRX-220's `badge_context`: what the member was doing when B0 opened. */
export interface BadgeContext {
  trigger_surface: string;
  pending_action?: {
    kind: string;
    gate: string;
    target_user_id?: string;
    target_ref?: string;
  };
}

/** The contract's `BadgeApplication`. */
export interface BadgeApplicationView {
  id: string;
  status: string;
  steps_done: BadgeStep[];
  current_step: BadgeStep;
  trigger_surface: string | null;
  fix_step: BadgeStep | null;
  submitted_at: string | null;
  sla_due_at: string | null;
}

type Row = {
  id: string;
  status: string;
  steps_done: string[];
  trigger_surface: string | null;
  fix_step: BadgeStep | null;
  submitted_at: string | null;
  sla_due_at: string | null;
};

const OPEN = sql`status IN ('draft', 'submitted', 'in_review', 'needs_fix')`;
const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const COLUMNS = sql`id::text AS id, status::text AS status, steps_done::text[] AS steps_done,
  trigger_surface, fix_step::text AS fix_step, ${iso('submitted_at')} AS submitted_at,
  ${iso('sla_due_at')} AS sla_due_at`;

/**
 * TRX-221 (coordinator, 12 Dec 2026): the main photo is accepted when the main slot's asset is
 * `active` (processed, moderation approved, face match passed or not required). MOD-06-API-04's
 * liveness gate (`409 main_photo_required`) asks the same question.
 */
export const mainPhotoAccepted = async (tx: Tx, memberId: string): Promise<boolean> => {
  const [row] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM profile_media pm JOIN media_assets a ON a.id = pm.media_id
       WHERE pm.user_id = ${memberId}::uuid AND pm.is_main AND a.user_id = ${memberId}::uuid
         AND a.status = 'active' AND a.deleted_at IS NULL
    ) AS ok`);
  return row?.ok === true;
};

/** The derived steps' state (photo, about, media); the submit and fix of MOD-06-API-05 read it too. */
export const derivedState = async (tx: Tx, memberId: string) => {
  const [bio] = await tx.execute<{ has_bio: boolean }>(sql`
    SELECT coalesce(length(btrim(bio)), 0) > 0 AS has_bio FROM profiles
     WHERE user_id = ${memberId}::uuid`);
  return {
    mainPhotoAccepted: await mainPhotoAccepted(tx, memberId),
    hasBio: bio?.has_bio === true,
  };
};

const view = async (tx: Tx, memberId: string, row: Row): Promise<BadgeApplicationView> => ({
  id: row.id,
  status: row.status,
  ...effectiveSteps(row.steps_done, await derivedState(tx, memberId)),
  trigger_surface: row.trigger_surface,
  fix_step: row.fix_step,
  submitted_at: row.submitted_at,
  sla_due_at: row.sla_due_at,
});

const openRow = async (tx: Tx, memberId: string, lock: boolean): Promise<Row | undefined> => {
  const [row] = await tx.execute<Row>(sql`
    SELECT ${COLUMNS} FROM badge_applications
     WHERE user_id = ${memberId}::uuid AND ${OPEN}
     ${lock ? sql`FOR UPDATE` : sql``}`);
  return row;
};

/**
 * The member's open application, in the contract's shape with the derived steps, or (with
 * `latest`) the newest one when none is open; null when there is none.
 */
export const readApplicationView = async (
  tx: Tx,
  memberId: string,
  options: { latest?: boolean } = {},
): Promise<BadgeApplicationView | null> => {
  const open = await openRow(tx, memberId, false);
  if (open) return view(tx, memberId, open);
  if (!options.latest) return null;
  const [latest] = await tx.execute<Row>(sql`
    SELECT ${COLUMNS} FROM badge_applications WHERE user_id = ${memberId}::uuid
     ORDER BY started_at DESC, id DESC LIMIT 1`);
  return latest ? view(tx, memberId, latest) : null;
};

/**
 * The pending action the member was stopped at (TRX-220): one live row per member and gate; a
 * newer attempt replaces an older one still waiting.
 */
export const capturePendingAction = async (
  tx: Tx,
  memberId: string,
  action: NonNullable<BadgeContext['pending_action']>,
): Promise<void> => {
  await tx.execute(sql`
    DELETE FROM pending_actions
     WHERE user_id = ${memberId}::uuid AND gate = ${action.gate} AND completed_at IS NULL`);
  await tx.execute(sql`
    INSERT INTO pending_actions (user_id, kind, target_user_id, target_ref, gate)
    VALUES (${memberId}::uuid, ${action.kind}, ${action.target_user_id ?? null}::uuid,
            ${action.target_ref ?? null}::uuid, ${action.gate})`);
};

/**
 * The open application, locked; or, with no open one and a `badge_context`, a new `draft` with
 * its trigger surface and pending action (TRX-220); else null (the step goes on without one).
 * Rule 3 (`uq_badge_open`): a concurrent second draft maps to the first.
 */
export const ensureDraft = async (
  tx: Tx,
  memberId: string,
  context?: BadgeContext,
): Promise<{ id: string; created: boolean } | null> => {
  const open = await openRow(tx, memberId, true);
  if (open) return { id: open.id, created: false };
  if (!context) return null;
  const [inserted] = await tx.execute<{ id: string }>(sql`
    INSERT INTO badge_applications (user_id, trigger_surface)
    VALUES (${memberId}::uuid, ${context.trigger_surface})
    ON CONFLICT (user_id) WHERE status IN ('draft', 'submitted', 'in_review', 'needs_fix')
      DO NOTHING
    RETURNING id::text AS id`);
  if (!inserted) {
    const raced = await openRow(tx, memberId, true);
    return raced ? { id: raced.id, created: false } : null;
  }
  if (context.pending_action) await capturePendingAction(tx, memberId, context.pending_action);
  return { id: inserted.id, created: true };
};

/**
 * Records a step on the open application (rule 4: every step autosaves) and moves `current_step`
 * to the first step not done, the derived ones counted. Only recorded steps are stored. No open
 * application: nothing to record.
 */
export const markStepDone = async (tx: Tx, memberId: string, step: BadgeStep): Promise<void> => {
  const open = await openRow(tx, memberId, true);
  if (!open) return;
  const stored = withStep(open.steps_done, step);
  const { current_step } = effectiveSteps(stored, await derivedState(tx, memberId));
  await tx.execute(sql`
    UPDATE badge_applications
       SET steps_done = ${`{${stored.join(',')}}`}::badge_step_t[],
           current_step = ${current_step}::badge_step_t
     WHERE id = ${open.id}::uuid`);
};
