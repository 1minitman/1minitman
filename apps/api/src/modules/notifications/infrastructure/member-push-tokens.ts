import type { PushToken, RegisterPushToken } from '@1minitman/contracts';
import { forgetPushToken, registerPushToken, withMemberTx, type Database } from '@1minitman/db';

// A member's push tokens (MOD-11-API-02; TRX-175; GAP-MOD11-57 to -61). The statements live in
// `@1minitman/db` (`push-tokens.ts`), shared with MOD-03's sign-out and the worker; each names
// the member, since `push_tokens` has no row-level security.

export interface MemberPushTokens {
  /** GAP-MOD11-58: one upsert for a new token and a known one; the device is the session's. */
  register(memberId: string, sessionId: string, input: RegisterPushToken): Promise<PushToken>;
  /** Deletes the member's own token; anything else is left as it is. */
  forget(memberId: string, token: string): Promise<void>;
}

export const createMemberPushTokens = (database: Database): MemberPushTokens => ({
  register: (memberId, sessionId, input) =>
    withMemberTx(database, memberId, async (tx) => {
      const record = await registerPushToken(tx, {
        memberId,
        sessionId,
        token: input.token,
        platform: input.platform,
        osPermission: input.os_permission,
      });
      return {
        id: record.id,
        platform: record.platform,
        os_permission: record.osPermission,
        is_active: record.isActive,
        created_at: record.createdAt,
      };
    }),
  forget: (memberId, token) =>
    withMemberTx(database, memberId, (tx) => forgetPushToken(tx, memberId, token)),
});
