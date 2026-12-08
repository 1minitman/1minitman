import { withAdminTx, type Database } from '@1minitman/db';
import { adminSessions } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import {
  generateSessionToken,
  hashSessionToken,
  sessionTimes,
  type SessionState,
  sessionState,
} from '../domain/session';

// Admin sessions in `admin_sessions` (MOD-01-API-01). Only the token's hash is stored. Sign-in
// (MOD-01-API-04) calls `issue` after the second factor; every guarded request calls `resolve`.
// Keep-alive, revocation and the sessions list: `session-repository.ts` (MOD-01-API-05).

export interface IssueSessionInput {
  adminId: string;
  /** The factor that was just verified (`admin_mfa_factors.id`); null for a recovery code. */
  mfaFactorId: string | null;
  ip?: string;
  userAgent?: string;
  ipCountry?: string;
  ipCity?: string;
  asn?: number;
  /** `admin.session_idle_minutes`, read by the caller. */
  idleMinutes: number;
  /**
   * False for an invite's enrolment session: no factor was checked, so the session does not count
   * as a fresh factor check for step-up (MOD-01-API-05).
   */
  verified?: boolean;
  now?: Date;
}

export interface IssuedSession {
  sessionId: string;
  /** Goes into the cookie and nowhere else: never logged, never stored. */
  token: string;
  idleExpiresAt: Date;
  expiresAt: Date;
}

export interface ResolvedSession {
  sessionId: string;
  adminId: string;
  state: SessionState;
}

export interface AdminSessionStore {
  issue: (input: IssueSessionInput) => Promise<IssuedSession>;
  /** The session a token belongs to and whether it can be used now; null when unknown. */
  resolve: (token: string, now?: Date) => Promise<ResolvedSession | null>;
}

export const createAdminSessionStore = (database: Database): AdminSessionStore => ({
  issue: async (input) => {
    const now = input.now ?? new Date();
    const token = generateSessionToken();
    const { idleExpiresAt, expiresAt } = sessionTimes(now, input.idleMinutes);
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminSessions)
        .values({
          adminId: input.adminId,
          tokenHash: hashSessionToken(token),
          mfaFactorId: input.mfaFactorId,
          mfaVerifiedAt: now,
          // Step-up freshness (rule 6) is read from `reauth_at`: an invite checked no factor.
          reauthAt: input.verified === false ? null : now,
          ip: input.ip,
          userAgent: input.userAgent,
          ipCountry: input.ipCountry,
          ipCity: input.ipCity,
          asn: input.asn,
          createdAt: now,
          lastSeenAt: now,
          idleExpiresAt,
          expiresAt,
        })
        .returning({ id: adminSessions.id }),
    );
    if (!row) throw new Error('admin session insert returned no row');
    return { sessionId: row.id, token, idleExpiresAt, expiresAt };
  },

  resolve: async (token, now = new Date()) => {
    const [row] = await database.db
      .select({
        id: adminSessions.id,
        adminId: adminSessions.adminId,
        revokedAt: adminSessions.revokedAt,
        idleExpiresAt: adminSessions.idleExpiresAt,
        expiresAt: adminSessions.expiresAt,
      })
      .from(adminSessions)
      .where(eq(adminSessions.tokenHash, hashSessionToken(token)))
      .limit(1);
    if (!row) return null;
    return { sessionId: row.id, adminId: row.adminId, state: sessionState(row, now) };
  },
});
