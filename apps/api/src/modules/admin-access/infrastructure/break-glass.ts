import {
  breakGlassAccount,
  BreakGlassRefused,
  closeBreakGlass,
  openBreakGlass,
  openBreakGlassGrant,
  type BreakGlassRefusal,
  type Database,
} from '@1minitman/db';
import type { ProblemCode } from '@1minitman/contracts';
import { adminUsers } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { ApprovalExecutor, ApprovalRegistry } from '../application/approval-registry';
import type { SessionsEnded } from '../application/sessions';
import { withAuditedAdminTx, type AuditContext } from './audit-writer';

// Break-glass in the API (MOD-01-API-09 (c), rule 24, [ADM A03g], TRX-123). Opening is an
// approval request (`security.break_glass`: reason, approval, step-up; points 13 and 15):
// `breakglass.activate.request`, then `breakglass.activate` when a second super admin approves.
// Closing is done at once (`POST /break-glass/close`), an exception to the permission's
// `requires_approval`: waiting for a second person would keep the emergency access open. The
// steps themselves are `@1minitman/db`'s, shared with the expiry job and the offline CLI.

export const BREAK_GLASS_PERMISSION = 'security.break_glass';
export const BREAK_GLASS_ACTION = 'breakglass.activate';

const REFUSAL_CODES: Record<BreakGlassRefusal, ProblemCode> = {
  no_account: 'not_found',
  not_suspended: 'illegal_state',
  live_grant: 'illegal_state',
  not_open: 'illegal_state',
};

const refusal = (reason: BreakGlassRefusal) => ({
  code: REFUSAL_CODES[reason],
  ...(REFUSAL_CODES[reason] === 'illegal_state' ? { details: { cause: reason } } : {}),
});

/**
 * Target `admin_user/<the break-glass account>`; the touched fields are its status and whether a
 * grant is open, so a close or another activation in between refuses the approval (rule 34).
 */
export const breakGlassExecutor: ApprovalExecutor = {
  action: BREAK_GLASS_ACTION,
  permissionKey: BREAK_GLASS_PERMISSION,
  targetType: 'admin_user',
  parse: (change) => (change && typeof change === 'object' ? {} : null),
  async current(tx, targetId) {
    const account = await breakGlassAccount(tx, true);
    if (!account || account.id !== targetId) return null;
    return {
      status: account.status,
      open_grant: (await openBreakGlassGrant(tx, account.id)) !== null,
    };
  },
  async check(tx, targetId) {
    const account = await breakGlassAccount(tx);
    if (!account || account.id !== targetId) return { code: 'not_found' };
    if (await openBreakGlassGrant(tx, account.id)) return refusal('live_grant');
    if (account.status !== 'suspended') return refusal('not_suspended');
    return null;
  },
  // The account never asks for itself; nor decides, being suspended until opened.
  barred: (_tx, adminId, targetId) => Promise.resolve(adminId === targetId),
  async execute(tx, { requestedBy }) {
    try {
      const opened = await openBreakGlass(tx, { grantedBy: requestedBy });
      return { before: opened.before, after: opened.after, plain: opened.plain };
    } catch (error) {
      // `check` ran just before under the same locks, so this is a race lost in between.
      if (error instanceof BreakGlassRefused) {
        const { code, ...rest } = refusal(error.refusal);
        throw new ProblemError(code, 'details' in rest ? rest.details : undefined);
      }
      throw error;
    }
  },
};

export const registerBreakGlassExecutor = (registry: ApprovalRegistry): void => {
  registry.register(breakGlassExecutor);
};

export type BreakGlassClose =
  | {
      ok: true;
      adminId: string;
      grantId: string;
      incidentId: string;
      sessionsEnded: number;
    }
  | { ok: false; code: ProblemCode; details?: Record<string, unknown> };

export interface BreakGlass {
  /** The id of the single `is_break_glass` account, or null when none exists. */
  accountId(): Promise<string | null>;
  /** Closes it now, in one audited transaction; `session.revoked` once committed. */
  close(context: AuditContext & { actorKind: 'admin' }): Promise<BreakGlassClose>;
}

export const createBreakGlass = (
  database: Database,
  deps: { sessionsEnded?: SessionsEnded } = {},
): BreakGlass => ({
  async accountId() {
    // A read: the approval's executor locks and checks the row again (rule 34).
    const [account] = await database.db
      .select({ id: adminUsers.id })
      .from(adminUsers)
      .where(eq(adminUsers.isBreakGlass, true))
      .limit(1);
    return account?.id ?? null;
  },
  async close(context) {
    try {
      const closed = await withAuditedAdminTx(database, context, (tx, audit) =>
        closeBreakGlass(tx, { closedBy: context.adminId, cause: 'closed', audit }),
      );
      if (closed.sessionsEnded > 0) {
        await deps.sessionsEnded?.(closed.adminId).catch(() => undefined);
      }
      return {
        ok: true,
        adminId: closed.adminId,
        grantId: closed.grantId,
        incidentId: closed.incidentId,
        sessionsEnded: closed.sessionsEnded,
      };
    } catch (error) {
      if (error instanceof BreakGlassRefused) return { ok: false, ...refusal(error.refusal) };
      throw error;
    }
  },
});
