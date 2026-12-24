import { ProblemError } from '../../../platform/errors';
import { grantEndsInFuture, uniqueIds } from '../domain/member-actions';
import type { AccountSignal } from './account-signal';
import type {
  ActionLogger,
  Actor,
  BillingPort,
  ClearableField,
  MemberActionStore,
  MemberScope,
  RectifyChange,
  ReverificationInput,
  SessionDenyList,
} from './member-actions-ports';

// MOD-05-API-04 (P-0399, TRX-213): rectify, nickname reset, content clear, hide, sessions revoke,
// comp grant and credit [ADM A11]. Scope first (rule 2: 404 outside it), then the change with its
// audit row in one transaction (rule 7), then what happens after commit: the deny list, the
// account signal, the billing port.

export interface MemberActionDeps {
  store: MemberActionStore;
  scope: MemberScope;
  sessions: SessionDenyList;
  signal: AccountSignal;
  billing: BillingPort;
  logger: ActionLogger;
  now?: () => Date;
}

export const createMemberActions = ({
  store,
  scope,
  sessions,
  signal,
  billing,
  logger,
  now = () => new Date(),
}: MemberActionDeps) => {
  const inScope = async (actor: Actor, permission: string, memberId: string) => {
    if (!(await scope.inScope(actor.adminId, permission, memberId))) {
      throw new ProblemError('not_found');
    }
  };
  const result = (memberId: string, changed: string[]) => ({ member_id: memberId, changed });

  /** The sessions are revoked in the database; a deny-list failure leaves only short-lived access tokens. */
  const denyAfterCommit = async (memberId: string, ids: string[]) => {
    if (ids.length === 0) return;
    try {
      await sessions.deny(ids);
    } catch (error) {
      logger.warn('member sessions revoke: deny list failed', {
        member_id: memberId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  const revoke = async (actor: Actor, memberId: string) => {
    const ids = await store.revokeSessions(actor, memberId);
    await denyAfterCommit(memberId, ids);
    return ids.length;
  };

  return {
    async rectify(actor: Actor, memberId: string, change: RectifyChange) {
      await inScope(actor, 'users.update', memberId);
      return result(memberId, await store.rectify(actor, memberId, change));
    },

    async resetNickname(actor: Actor, memberId: string) {
      await inScope(actor, 'users.update', memberId);
      return result(memberId, await store.resetNickname(actor, memberId));
    },

    async clearContent(
      actor: Actor,
      memberId: string,
      fields: readonly ClearableField[],
      reasonCode: string,
    ) {
      await inScope(actor, 'users.update', memberId);
      return result(
        memberId,
        await store.clearContent(
          actor,
          memberId,
          uniqueIds(fields) as ClearableField[],
          reasonCode,
        ),
      );
    },

    async hideProfile(actor: Actor, memberId: string) {
      await inScope(actor, 'users.restrict', memberId);
      return result(memberId, await store.hideProfile(actor, memberId));
    },

    async revokeSessions(actor: Actor, memberId: string) {
      await inScope(actor, 'sessions.revoke', memberId);
      return { member_id: memberId, revoked: await revoke(actor, memberId) };
    },

    async revokeSessionsBulk(actor: Actor, memberIds: readonly string[]) {
      const ids = uniqueIds(memberIds);
      const max = await store.bulkMax();
      if (ids.length > max) {
        throw new ProblemError('validation', {
          errors: [
            { path: 'member_ids', code: 'out_of_range', message: `At most ${max} members.` },
          ],
        });
      }
      const results: { member_id: string; outcome: 'revoked' | 'not_found'; revoked: number }[] =
        [];
      for (const memberId of ids) {
        if (!(await scope.inScope(actor.adminId, 'sessions.revoke', memberId))) {
          results.push({ member_id: memberId, outcome: 'not_found', revoked: 0 });
          continue;
        }
        try {
          results.push({
            member_id: memberId,
            outcome: 'revoked',
            revoked: await revoke(actor, memberId),
          });
        } catch (error) {
          if (error instanceof ProblemError && error.code === 'not_found') {
            results.push({ member_id: memberId, outcome: 'not_found', revoked: 0 });
          } else {
            throw error;
          }
        }
      }
      return { results };
    },

    async grant(actor: Actor, memberId: string, plan: 'premium' | 'gold', endsAt: string) {
      if (!grantEndsInFuture(endsAt, now())) {
        throw new ProblemError('validation', {
          errors: [{ path: 'ends_at', code: 'out_of_range', message: 'Must be in the future.' }],
        });
      }
      await inScope(actor, 'entitlements.grant', memberId);
      const granted = await store.grant(actor, memberId, plan, endsAt);
      await signal.entitlementsChanged(memberId);
      return {
        grant_id: granted.grant_id,
        plan,
        ends_at: new Date(endsAt).toISOString(),
        role: granted.role,
      };
    },

    /** A11 "Ask to re-verify" (MOD-05 plan §4.1; MOD-06 rule 23, P-0967). */
    async requestReverification(actor: Actor, memberId: string, input: ReverificationInput) {
      await inScope(actor, 'users.reverify', memberId);
      const opened = await store.requestReverification(actor, memberId, input);
      return { ...opened, member_id: memberId, status: 'open' as const };
    },

    async credit(
      actor: Actor,
      memberId: string,
      days: number,
      reason: 'service_issue' | 'goodwill',
    ) {
      await inScope(actor, 'entitlements.grant', memberId);
      const { credit_id } = await store.credit(actor, memberId, days, reason);
      let applied = false;
      try {
        applied = (await billing.applyCredit(credit_id)).applied;
      } catch (error) {
        // The credit is recorded; billing applies unapplied credits later (MOD-10).
        logger.warn('member credit: billing did not apply it', {
          credit_id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      return { credit_id, days, applied };
    },
  };
};

export type MemberActions = ReturnType<typeof createMemberActions>;
