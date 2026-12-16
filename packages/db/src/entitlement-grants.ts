import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

/*
 * The entitlement service's writes (MOD-10-API-02, P-0507; rule 4; migration 0115). Grants and the
 * role are written only by these definer functions, inside the caller's transaction; the caller
 * clears the cache and tells the member's sockets after the commit (`createEntitlementSignal` in
 * @1minitman/entitlements). Who may grant what is the database's rule (0115's header): the system
 * any source; an admin `badge`, `admin_comp` and `restriction_credit`; a member never.
 */

export type GrantSource = 'subscription' | 'trial' | 'badge' | 'admin_comp' | 'restriction_credit';
export type GrantActor = { kind: 'system' } | { kind: 'admin'; adminId: string };

export interface GrantInput {
  memberId: string;
  source: GrantSource;
  /** The subscription, trial, application, restriction … the grant comes from. */
  sourceId?: string | null;
  /** Required except for `badge`. */
  plan?: 'premium' | 'gold' | null;
  /** Given, a live grant with the same member, source, source id and start is returned again. */
  startsAt?: Date | null;
  endsAt?: Date | null;
  /** `role_history.reason` when the role changes. */
  reason: string;
  actor: GrantActor;
}

const adminOf = (actor: GrantActor) => (actor.kind === 'admin' ? actor.adminId : null);

/** Adds a grant (or finds the live one already added) and recomputes the role; the grant's id. */
export const grantEntitlement = async (tx: Pick<Tx, 'execute'>, input: GrantInput) => {
  const [row] = await tx.execute<{ id: string }>(sql`
    SELECT grant_entitlement(${input.memberId}::uuid, ${input.source}::grant_source_t,
                             ${input.sourceId ?? null}::uuid, ${input.plan ?? null}::plan_t,
                             ${input.startsAt ?? null}::timestamptz, ${input.endsAt ?? null}::timestamptz,
                             ${input.reason}, ${input.actor.kind}::actor_kind_t,
                             ${adminOf(input.actor)}::uuid)::text AS id`);
  return row!.id;
};

/** Revokes a grant (a repeat changes nothing) and recomputes the role; the role afterwards. */
export const revokeEntitlement = async (
  tx: Pick<Tx, 'execute'>,
  input: { grantId: string; reason: string; actor: GrantActor },
) => {
  const [row] = await tx.execute<{ role: string }>(sql`
    SELECT revoke_entitlement(${input.grantId}::uuid, ${input.reason}, ${input.actor.kind}::actor_kind_t,
                              ${adminOf(input.actor)}::uuid)::text AS role`);
  return row!.role;
};
