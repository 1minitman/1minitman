import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { destinationHint } from '../domain/otp';
import {
  ProviderTokenInvalid,
  ProviderUnavailable,
  type OAuthProvider,
  type ProviderIdentity,
} from '../domain/provider-token';
import type { NonceLedger, ProviderTokenVerifier } from './oauth-ports';
import type { LinkIdentityInput } from './oauth-sign-in';

/*
 * A member's sign-in methods, D17 (MOD-03-API-06b; rule 17; GAP-MOD03-30, GAP-MOD03-67 to -74;
 * TRX-162).
 *
 * A method is a password, a live Google or Apple identity, or a verified, sign-in-enabled phone
 * (GAP-MOD03-67). Adding and removing run in one member transaction that first locks the member's
 * `users` row, so two removals at once cannot both leave the other as the last (rule 17). Nothing
 * here signs anyone out or writes `login_attempts`; the "added" and "removed" security e-mails
 * wait for MOD-11's templates (GAP-MOD03-07, -31, -72).
 */

export type MethodKind = 'password' | OAuthProvider | 'phone';

/** One method as the store reads it. */
export interface MethodRow {
  method: MethodKind;
  addedAt: Date;
  lastUsedAt: Date | null;
  /** A provider's e-mail, when it shared one. */
  email: string | null;
  /** The phone's E.164 number. */
  e164: string | null;
}

/** PostgreSQL in `infrastructure/sign-in-methods-store.ts`; every call names the member. */
export interface SignInMethodsStore {
  /** Locks the member's `users` row for the rest of the transaction. */
  lockMember(tx: Tx, memberId: string): Promise<void>;
  methods(tx: Tx, memberId: string): Promise<MethodRow[]>;
  /** False when the member already has a password. */
  addPassword(tx: Tx, memberId: string, passwordHash: string): Promise<boolean>;
  /** Each returns false when the member had no such method. */
  removePassword(tx: Tx, memberId: string): Promise<boolean>;
  unlinkProvider(tx: Tx, memberId: string, provider: OAuthProvider): Promise<boolean>;
  disablePhone(tx: Tx, memberId: string): Promise<boolean>;
}

export interface SignInMethodsDeps {
  database: Database;
  store: SignInMethodsStore;
  /** 06a's identity writer, `linked_via = 'settings'`. */
  linkIdentity: (tx: Tx, input: LinkIdentityInput) => Promise<'linked' | 'conflict'>;
  verifier: ProviderTokenVerifier;
  nonces: NonceLedger;
  audiences: Record<OAuthProvider, readonly string[]>;
  /** API-01's new-password rule and Argon2id hash (`checkNewPassword`). */
  newPassword: (raw: string) => Promise<string>;
  logger: Logger;
}

export type AddMethodInput =
  | { method: OAuthProvider; idToken: string; nonce: string }
  | { method: 'password'; password: string };

/** A method as the API answers it (GAP-MOD03-68). */
export interface MethodView {
  method: MethodKind;
  addedAt: Date;
  lastUsedAt: Date | null;
  emailHint: string | null;
  phoneHint: string | null;
  removable: boolean;
}

const ORDER: Record<MethodKind, number> = { password: 0, google: 1, apple: 2, phone: 3 };

/** The list D17 shows: a fixed order, and the only method marked as not removable. */
export const methodViews = (rows: readonly MethodRow[]): MethodView[] =>
  [...rows]
    .sort((a, b) => ORDER[a.method] - ORDER[b.method])
    .map((row) => ({
      method: row.method,
      addedAt: row.addedAt,
      lastUsedAt: row.lastUsedAt,
      emailHint: row.email ? destinationHint('email', row.email) : null,
      phoneHint: row.e164 ? destinationHint('sms', row.e164) : null,
      removable: rows.length > 1,
    }));

export const createSignInMethods = (deps: SignInMethodsDeps) => {
  const inMember = <T>(memberId: string, fn: (tx: Tx) => Promise<T>) =>
    withMemberTx(deps.database, memberId, async (tx) => {
      await deps.store.lockMember(tx, memberId);
      return fn(tx);
    });

  /** As at sign-in (GAP-MOD03-27, -28), without a `login_attempts` row (GAP-MOD03-72). */
  const verified = async (
    provider: OAuthProvider,
    idToken: string,
    nonce: string,
  ): Promise<ProviderIdentity> => {
    let identity: ProviderIdentity;
    try {
      identity = await deps.verifier.verify({
        provider,
        idToken,
        rawNonce: nonce,
        audiences: deps.audiences[provider],
      });
    } catch (error) {
      if (error instanceof ProviderTokenInvalid) throw new ProblemError('provider_token_invalid');
      if (error instanceof ProviderUnavailable) {
        deps.logger.warn('provider keys unavailable', { provider, reason: error.reason });
        throw new ProblemError('provider_error');
      }
      throw error;
    }
    if (!(await deps.nonces.spend(provider, nonce, identity.expiresAt))) {
      throw new ProblemError('provider_token_invalid');
    }
    return identity;
  };

  const has = (rows: readonly MethodRow[], method: MethodKind) =>
    rows.some((row) => row.method === method);

  const list = async (memberId: string): Promise<MethodView[]> =>
    methodViews(
      await withMemberTx(deps.database, memberId, (tx) => deps.store.methods(tx, memberId)),
    );

  /** GAP-MOD03-69, -70: Google or Apple, or a first password. Answers the list after. */
  const add = async (memberId: string, input: AddMethodInput): Promise<MethodView[]> => {
    if (input.method === 'password') {
      // Checked and hashed before the transaction: the breach check is a network call.
      const hash = await deps.newPassword(input.password);
      return methodViews(
        await inMember(memberId, async (tx) => {
          if (!(await deps.store.addPassword(tx, memberId, hash))) {
            throw new ProblemError('method_already_linked');
          }
          return deps.store.methods(tx, memberId);
        }),
      );
    }
    const identity = await verified(input.method, input.idToken, input.nonce);
    return methodViews(
      await inMember(memberId, async (tx) => {
        if (has(await deps.store.methods(tx, memberId), input.method)) {
          throw new ProblemError('method_already_linked');
        }
        const linked = await deps.linkIdentity(tx, {
          memberId,
          provider: identity.provider,
          sub: identity.sub,
          email: identity.email,
          emailVerified: identity.emailVerified,
          isPrivateRelay: identity.isPrivateRelay,
          nameShared: false,
          linkedVia: 'settings',
        });
        // The member's own provider was ruled out above under the lock: the identity is live on
        // another account.
        if (linked === 'conflict') throw new ProblemError('provider_conflict');
        return deps.store.methods(tx, memberId);
      }),
    );
  };

  /** GAP-MOD03-71: never the last method (rule 17). */
  const remove = async (memberId: string, method: MethodKind): Promise<void> => {
    await inMember(memberId, async (tx) => {
      const rows = await deps.store.methods(tx, memberId);
      if (!has(rows, method)) throw new ProblemError('not_found');
      if (rows.length <= 1) throw new ProblemError('last_method');
      const removed =
        method === 'password'
          ? await deps.store.removePassword(tx, memberId)
          : method === 'phone'
            ? await deps.store.disablePhone(tx, memberId)
            : await deps.store.unlinkProvider(tx, memberId, method);
      if (!removed) throw new ProblemError('not_found');
    });
    // Apple token revocation is not done here (GAP-MOD03-32).
  };

  return { list, add, remove };
};

export type SignInMethods = ReturnType<typeof createSignInMethods>;
