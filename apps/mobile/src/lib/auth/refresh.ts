import type { TokenPair } from '@1minitman/contracts';
import { toAppError } from '../errors';

/**
 * The answers of `POST /v1/auth/refresh` that end the session: the member signs in again. A
 * refresh token that was already used (`token_reuse`) has ended every token of its session on the
 * server; a revoked, expired or ended session answers `session_expired` (MOD-03 plan §4.1).
 */
export const SESSION_ENDING_REASONS: ReadonlySet<string> = new Set([
  'session_expired',
  'token_reuse',
  'unauthenticated',
  'validation',
]);

/** A fresh access token, as the session store keeps it. */
export interface AccessToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface RefresherDeps {
  /** The refresh token in secure storage, or null when there is none (signed out). */
  readRefreshToken: () => Promise<string | null>;
  /** Saves the next refresh token; it replaces the one just used. */
  saveRefreshToken: (token: string) => Promise<void>;
  /** `POST /v1/auth/refresh`; throws an `AppError` on a refusal or no answer. */
  exchange: (refreshToken: string) => Promise<TokenPair>;
  /** Called with each new access token before the refresh resolves. */
  onAccessToken: (access: AccessToken) => void;
  /** The server ended the session: clear everything of this member from the device. */
  onSessionEnded: (reason: string) => Promise<void>;
  /** Called when the next refresh token could not be saved; the session goes on in memory. */
  onSaveFailed?: (thrown: unknown) => void;
}

const toAccess = (pair: TokenPair): AccessToken => ({
  token: pair.access_token,
  expiresAt: Date.parse(pair.access_token_expires_at),
});

/**
 * One refresh at a time (MOD-03 plan §4.1: a used refresh token sent again ends the session): a
 * call made while a refresh is running waits for that one and gets its answer.
 *
 * `refresh` resolves with the new access token, or null when there is no session any more: none
 * was stored, or the server ended it (`onSessionEnded` has then run). No answer, or a 5xx, rejects
 * with the `AppError` and leaves the session as it was, so the next call can try again.
 *
 * The newest refresh token is also kept in memory and used before the stored one: when secure
 * storage fails to save it, storage still holds the token just used, and sending that again would
 * end the session (`token_reuse`). `remember` sets it from outside (a sign-in's pair, or null at
 * sign-out), so a token of an earlier session is never sent.
 */
export const createRefresher = (deps: RefresherDeps) => {
  let running: Promise<AccessToken | null> | null = null;
  let latest: string | null = null;

  const run = async (): Promise<AccessToken | null> => {
    const current = latest ?? (await deps.readRefreshToken());
    if (!current) return null;
    let pair: TokenPair;
    try {
      pair = await deps.exchange(current);
    } catch (thrown) {
      const error = toAppError(thrown);
      if (!SESSION_ENDING_REASONS.has(error.reason)) throw error;
      latest = null;
      await deps.onSessionEnded(error.reason);
      return null;
    }
    // The token just used no longer works: the next one replaces it, in memory first.
    latest = pair.refresh_token;
    try {
      await deps.saveRefreshToken(pair.refresh_token);
    } catch (thrown) {
      // The session goes on with the token in memory, and the next refresh saves its successor.
      // Only a cold start before then finds the used token: the server answers `token_reuse` and
      // the member signs in again.
      deps.onSaveFailed?.(thrown);
    }
    const access = toAccess(pair);
    deps.onAccessToken(access);
    return access;
  };

  return {
    refresh: (): Promise<AccessToken | null> => {
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },
    remember: (token: string | null) => {
      latest = token;
    },
  };
};
