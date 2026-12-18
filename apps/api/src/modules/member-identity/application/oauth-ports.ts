import type { ClientKind } from '../../../platform/auth';
import type { OAuthProvider, ProviderIdentity } from '../domain/provider-token';
import type { IntegrityVerdict } from '../domain/device';

// The ports of Google and Apple sign-in (MOD-03-API-06a); adapters in `infrastructure/`.

export interface VerifyInput {
  provider: OAuthProvider;
  idToken: string;
  rawNonce: string;
  audiences: readonly string[];
}

/** Checks signature, issuer, audience, time and nonce (GAP-MOD03-27, -28, -33). */
export interface ProviderTokenVerifier {
  verify(input: VerifyInput): Promise<ProviderIdentity>;
}

/** GAP-MOD03-27: a provider nonce is spent once. */
export interface NonceLedger {
  /** True the first time; false when this nonce was already spent. */
  spend(provider: OAuthProvider, rawNonce: string, tokenExpiresAt: number): Promise<boolean>;
}

/** What an S2 link token remembers (GAP-MOD03-29). */
export interface PendingLink {
  memberId: string;
  provider: OAuthProvider;
  sub: string;
  email: string | null;
  emailVerified: boolean;
  isPrivateRelay: boolean;
  /** The device that started the link: the session opens on it. */
  device: {
    fingerprintHash: string;
    platform: 'ios' | 'android' | 'web';
    integrity: IntegrityVerdict;
    ip: string | null;
    /** The link's starting request (P-0517); a link stored before it has none, read as app. */
    clientKind?: ClientKind;
    /**
     * Display only, already cleaned and cut by the route (TRX-182, P-0316). Optional: a link
     * created before these were carried reads without them.
     */
    model?: string | null;
    osVersion?: string | null;
    city?: string | null;
  };
  /** The S2 code sent for it, once one is. */
  otpChallengeId?: string;
}

export interface LinkTokens {
  create(link: PendingLink): Promise<{ token: string; expiresAt: Date }>;
  /** A live link; null when unknown, spent or expired. */
  read(token: string): Promise<PendingLink | null>;
  /** Records the code sent for it; keeps the expiry. */
  update(token: string, link: PendingLink): Promise<void>;
  /** Spends it; false when it was already spent (two links racing: only one wins). */
  take(token: string): Promise<boolean>;
}
