import { forgetEndedSessionsPushTokens, withMemberTx, type Database, type Tx } from '@1minitman/db';
import type { SessionAuthMethod, SessionRevokeReason } from '@1minitman/db/schema';
import type { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import type {
  ClientKind,
  RecentAuthCheck,
  ReauthMethod,
  ReauthWindowMethod,
} from '../../../platform/auth';
import { reauthMethodOf, sessionDenyKey } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import { inetOrNull } from '../../../platform/http/inet';
import type { Logger } from '../../../platform/logger';
import { liveValue, type LiveNumber } from '../../../platform/settings';
import { ACCESS_TOKEN_SECONDS, type AccessTokens } from './token-access';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// The member token service (MOD-03-API-02, rules 13, 14, 25; [TR §8.1], [TR §8.2], TRX-139).
//
// A session is one refresh-token family. Each refresh token is 32 random bytes (base64url),
// stored only as its SHA-256 digest, used once: a refresh marks it used and issues the next one
// in the same transaction, the token row locked, so two uses of one token give one success and
// one reuse. A reuse revokes the session (`token_reuse`) and every token in it, strictly, with
// no grace window (TRX-139). Every revocation also sets `sess:deny:{session}` for as long as an
// access token can live, so the session stops at once, not when its access token expires.

/** [TR §8.1]: a refresh token lives 30 days, never past its session's absolute end. */
export const REFRESH_TOKEN_DAYS = 30;

/** [TR §8.2]: sensitive endpoints need a re-authentication within the last 5 minutes. */
export const REAUTH_SECONDS = 5 * 60;

/** The owner's absolute session lifetime (90 days, TRX-131 (4)). */
export const SESSION_ABSOLUTE_DAYS_KEY = 'auth.session_absolute_days';

/** How long a deny entry must outlive the newest access token of the session, with clock slack. */
export const DENY_SECONDS = ACCESS_TOKEN_SECONDS + 60;

/** The re-auth window of a session (GAP-MOD03-08 (b), TRX-139). */
export const reauthKey = (sessionId: string) => `reauth:${sessionId}`;

/** Every Redis command on a request has a timeout (1MM-STD-16 §6), as the deny list's read. */
export const REAUTH_TIMEOUT_MS = 100;

const digest = (token: string) => createHash('sha256').update(token).digest();

const newRefreshToken = () => {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: digest(token) };
};

/** A refresh token is 43 base64url characters; anything else is not looked up. */
const REFRESH_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface TokenPair {
  sessionId: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

export interface StartSessionInput {
  memberId: string;
  authMethod: SessionAuthMethod;
  deviceId?: string | null;
  ip?: string | null;
  city?: string | null;
  /** `web` when the request that signed in was in web mode (`X-Client-Mode: web`); else `app`. */
  clientKind: ClientKind;
}

export type RefreshRefusal = 'unauthenticated' | 'session_expired' | 'token_reuse';

export interface SessionTokens {
  /**
   * Opens a session and its first token pair inside the caller's member transaction (the
   * sign-in that verified the member). Throws 503 `dependency_unavailable` when the absolute
   * lifetime is not configured.
   */
  startSession(tx: Tx, input: StartSessionInput): Promise<TokenPair>;
  /**
   * Rotates a refresh token; a refusal names the 401 code. A `token_reuse` refusal names the
   * session it ended (`sessionId`, from the token's own row), for the warn line of 1MM-STD-13
   * section 7.3 (P-1088).
   */
  refresh(
    refreshToken: string,
  ): Promise<TokenPair | { refused: RefreshRefusal; sessionId?: string }>;
  /**
   * Ends sessions of a member inside the caller's transaction and returns their ids; call
   * `deny()` with them after the commit. `sessionIds` limits it to those; `except` keeps one.
   */
  revoke(
    tx: Tx,
    input: {
      memberId: string;
      reason: SessionRevokeReason;
      sessionIds?: string[];
      except?: string;
    },
  ): Promise<string[]>;
  /**
   * Puts sessions on the deny list (after the transaction that revoked them committed). Rejects
   * when Redis fails or does not answer within the timeout; the caller decides what that means.
   */
  deny(sessionIds: string[]): Promise<void>;
  /**
   * Opens the 5-minute re-auth window of a session (after a successful re-authentication), with
   * the method used as its value. Without a method the value is `1`, which reads as `unknown`.
   */
  openReauthWindow(sessionId: string, method?: ReauthMethod): Promise<void>;
  /**
   * The method of the session's open window, `unknown` when it names none, null when no window is
   * open. Rejects when Redis fails or does not answer within the timeout (fail closed).
   */
  reauthMethod(sessionId: string): Promise<ReauthWindowMethod | null>;
  /** The `M+` check for `requireRecentAuth()`. */
  recentAuth: RecentAuthCheck;
}

/** Rejects when `promise` does not settle within the timeout (P-1006: read at each command). */
const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: LiveNumber,
  what: string,
): Promise<T> => {
  const ms = liveValue(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * P-1159 (TRX-933): `users.last_active_at` for the member of this transaction, written at most
 * once in 15 minutes by `touch_member_activity()` (migration 0337), which reads the member from
 * the transaction (`app.user_id`), never from an argument.
 */
export const touchMemberActivity = async (tx: Tx): Promise<void> => {
  await tx.execute(sql`SELECT touch_member_activity()`);
};

/** Inserts a refresh token of the session, ending at most at the session's absolute end. */
const insertRefreshToken = async (tx: Tx, sessionId: string, absoluteEnd: Date) => {
  const { token, hash } = newRefreshToken();
  const [row] = await tx.execute<{ id: string; expires_at: string }>(sql`
    INSERT INTO refresh_tokens (session_id, token_hash, expires_at)
    VALUES (${sessionId}::uuid, ${hash},
            LEAST(now() + make_interval(days => ${REFRESH_TOKEN_DAYS}),
                  ${absoluteEnd.toISOString()}::timestamptz))
    RETURNING id::text AS id, expires_at::text AS expires_at`);
  return { id: row!.id, token, expiresAt: new Date(row!.expires_at) };
};

/**
 * Opens a session row and its first refresh token inside the caller's member transaction, with
 * no access token: `startSession()` adds one, and the local member seed (P-0667) hands the
 * refresh token to the app, which exchanges it. Throws 503 `dependency_unavailable` when the
 * absolute lifetime is not configured.
 */
export const openSession = async (
  tx: Tx,
  input: StartSessionInput,
): Promise<{ sessionId: string; refresh: { token: string; expiresAt: Date } }> => {
  const [config] = await tx.execute<{ days: unknown }>(
    sql`SELECT value AS days FROM remote_config WHERE key = ${SESSION_ABSOLUTE_DAYS_KEY}`,
  );
  const days = Number(config?.days);
  if (!Number.isInteger(days) || days < 1) throw new ProblemError('dependency_unavailable');
  const [session] = await tx.execute<{ id: string; absolute: string }>(sql`
    INSERT INTO sessions (user_id, device_id, auth_method, absolute_expires_at, ip, city,
                          client_kind)
    VALUES (${input.memberId}::uuid, ${input.deviceId ?? null}::uuid, ${input.authMethod},
            now() + make_interval(days => ${days}), ${inetOrNull(input.ip)}::inet,
            ${input.city ?? null}, ${input.clientKind})
    RETURNING id::text AS id, absolute_expires_at::text AS absolute`);
  const refresh = await insertRefreshToken(tx, session!.id, new Date(session!.absolute));
  return { sessionId: session!.id, refresh };
};

export const createSessionTokens = (deps: {
  database: Database;
  redis: RedisClient;
  access: AccessTokens;
  /** One timeout for every Redis command here (the window read and the deny-list writes). */
  reauthTimeoutMs?: LiveNumber;
  logger?: Logger;
}): SessionTokens => {
  const { database, redis, access } = deps;
  const reauthTimeoutMs = deps.reauthTimeoutMs ?? defaultRedisCommandTimeout;

  const pairOf = (
    memberId: string,
    sessionId: string,
    clientKind: ClientKind,
    refresh: { token: string; expiresAt: Date },
  ): TokenPair => {
    const issued = access.issue({ memberId, sessionId, clientKind });
    return {
      sessionId,
      accessToken: issued.token,
      accessTokenExpiresAt: issued.expiresAt,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt,
    };
  };

  const deny = async (sessionIds: string[]) => {
    for (const id of sessionIds) {
      await withTimeout(
        redis.set(sessionDenyKey(id), '1', 'EX', DENY_SECONDS),
        reauthTimeoutMs,
        'session deny list',
      );
    }
  };

  return {
    async startSession(tx, input) {
      const opened = await openSession(tx, input);
      // P-1159 (TRX-933): a member who signs in is active now (at most once in 15 minutes).
      await touchMemberActivity(tx);
      return pairOf(input.memberId, opened.sessionId, input.clientKind, opened.refresh);
    },

    async refresh(refreshToken) {
      if (!REFRESH_TOKEN.test(refreshToken)) return { refused: 'unauthenticated' };
      const hash = digest(refreshToken);
      // No row-level security on these tables; the member is needed for the member transaction.
      const [owner] = await database.db.execute<{ user_id: string }>(sql`
        SELECT s.user_id::text AS user_id FROM refresh_tokens t
          JOIN sessions s ON s.id = t.session_id
         WHERE t.token_hash = ${hash}`);
      if (!owner) return { refused: 'unauthenticated' };
      const memberId = owner.user_id;

      type Outcome = { pair: TokenPair } | { refused: RefreshRefusal; reused?: string };
      const outcome = await withMemberTx(database, memberId, async (tx): Promise<Outcome> => {
        const [row] = await tx.execute<{
          id: string;
          session_id: string;
          used: boolean;
          expired: boolean;
          revoked: boolean;
          ended: boolean;
          absolute: string;
          client_kind: ClientKind;
          device_known: boolean;
          banned: boolean;
        }>(sql`
          SELECT t.id::text AS id, t.session_id::text AS session_id, s.client_kind,
                 t.used_at IS NOT NULL AS used, t.expires_at <= now() AS expired,
                 s.revoked_at IS NOT NULL AS revoked, s.absolute_expires_at <= now() AS ended,
                 s.absolute_expires_at::text AS absolute,
                 d.fingerprint_hash IS NOT NULL AS device_known,
                 EXISTS (SELECT 1 FROM risk_devices r
                          WHERE r.fingerprint_hash = d.fingerprint_hash
                            AND r.banned_at IS NOT NULL) AS banned
            FROM refresh_tokens t JOIN sessions s ON s.id = t.session_id
            LEFT JOIN devices d ON d.id = s.device_id
           WHERE t.token_hash = ${hash}
             FOR UPDATE OF t, s`);
        if (!row) return { refused: 'unauthenticated' };
        if (row.revoked || row.ended || row.expired) return { refused: 'session_expired' };
        // P-0864 (GAP-MOD09-68): a device banned in A17 ends its session here and is signed out;
        // signing in again meets `device_unavailable`. A session with no device to judge (the
        // billing web app's, or one whose device row is gone) goes on (coordinator, 22 Dec 2026).
        if (row.banned) {
          await tx.execute(sql`
            UPDATE sessions SET revoked_at = now(), revoke_reason = 'admin'
             WHERE id = ${row.session_id}::uuid`);
          await forgetEndedSessionsPushTokens(tx, memberId, [row.session_id]);
          return { refused: 'unauthenticated' };
        }
        if (!row.device_known && row.client_kind === 'app') {
          deps.logger?.warn('refresh: app session without a device row, ban not checked', {
            kind: 'device_missing',
          });
        }
        // The token is claimed only while unused: with the row lock above this is the second
        // guard, so two uses of one token can never both rotate.
        const claimed = row.used
          ? []
          : await tx.execute(sql`
              UPDATE refresh_tokens SET used_at = now()
               WHERE id = ${row.id}::uuid AND used_at IS NULL
              RETURNING id`);
        if (claimed.length === 0) {
          // Rule 13: a used token came back, so the family may be in two hands. End it all.
          await tx.execute(sql`
            UPDATE sessions SET revoked_at = now(), revoke_reason = 'token_reuse'
             WHERE id = ${row.session_id}::uuid`);
          // The device may be in other hands: its push tokens go (GAP-MOD03-87).
          await forgetEndedSessionsPushTokens(tx, memberId, [row.session_id]);
          await tx.execute(sql`
            UPDATE refresh_tokens SET used_at = now()
             WHERE session_id = ${row.session_id}::uuid AND used_at IS NULL`);
          return { refused: 'token_reuse', reused: row.session_id };
        }
        const next = await insertRefreshToken(tx, row.session_id, new Date(row.absolute));
        await tx.execute(sql`
          UPDATE refresh_tokens SET replaced_by = ${next.id}::uuid WHERE id = ${row.id}::uuid`);
        await tx.execute(
          sql`UPDATE sessions SET last_used_at = now() WHERE id = ${row.session_id}::uuid`,
        );
        // P-1159: an app in use refreshes about every 15 minutes (the access token's life).
        await touchMemberActivity(tx);
        // The session's own kind, fixed at sign-in: a refresh never reads the request's mode.
        return { pair: pairOf(memberId, row.session_id, row.client_kind, next) };
      });

      if ('pair' in outcome) return outcome.pair;
      if (outcome.reused) {
        // The revocation is committed: the session can never refresh again. The deny entry only
        // stops its last access token early (at most 15 minutes), so a Redis failure here is
        // logged and the answer stays `token_reuse` rather than a 500 (review of #160).
        try {
          await deny([outcome.reused]);
        } catch (error) {
          deps.logger?.error('session deny list not written after token reuse', {
            session_id: outcome.reused,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return outcome.reused
        ? { refused: outcome.refused, sessionId: outcome.reused }
        : { refused: outcome.refused };
    },

    async revoke(tx, input) {
      if (input.sessionIds?.length === 0) return [];
      const only = input.sessionIds
        ? sql`AND id IN (${sql.join(
            input.sessionIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;
      const except = input.except ? sql`AND id <> ${input.except}::uuid` : sql``;
      const rows = await tx.execute<{ id: string }>(sql`
        UPDATE sessions SET revoked_at = now(), revoke_reason = ${input.reason}
         WHERE user_id = ${input.memberId}::uuid AND revoked_at IS NULL ${only} ${except}
        RETURNING id::text AS id`);
      const ids = rows.map((r) => r.id);
      if (ids.length > 0) {
        await tx.execute(sql`
          UPDATE refresh_tokens SET used_at = now()
           WHERE used_at IS NULL AND session_id IN (${sql.join(
             ids.map((id) => sql`${id}::uuid`),
             sql`, `,
           )})`);
      }
      return ids;
    },

    deny,

    async openReauthWindow(sessionId, method) {
      await redis.set(reauthKey(sessionId), method ?? '1', 'EX', REAUTH_SECONDS);
    },

    reauthMethod: async (sessionId) =>
      reauthMethodOf(
        await withTimeout(redis.get(reauthKey(sessionId)), reauthTimeoutMs, 're-auth window'),
      ),

    recentAuth: {
      isRecent: (principal) =>
        withTimeout(
          redis.exists(reauthKey(principal.sessionId)),
          reauthTimeoutMs,
          're-auth window',
        ),
    },
  };
};
