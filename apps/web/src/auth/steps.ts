import type { Provider } from '../lib/oauth';
import type { AccountStatus, CodeChannel } from '../lib/sign-in';

/** A sign-in waiting for the new-device code (L2, L3). */
export interface PendingSignIn {
  token: string;
  channels: CodeChannel[];
}

/** A code sent by `POST /v1/auth/device/start`. */
export interface SentCode {
  channel: CodeChannel;
  destinationHint: string;
  resendAt: string;
  expiresAt: string;
}

/** Where the app is. The web app has no router yet: sign-in is one flow of steps. */
export type Step =
  | { kind: 'booting' }
  | { kind: 'signIn'; notice?: string | undefined }
  // P-1252: the e-mail typed at L1, when the pause came from a password sign-in (for X1's reset).
  | { kind: 'locked'; until: string; email?: string | undefined }
  | { kind: 'confirmDevice'; pending: PendingSignIn; notice?: string | undefined }
  | { kind: 'enterCode'; pending: PendingSignIn; sent: SentCode }
  | { kind: 'home'; accountStatus: AccountStatus }
  // Password reset (MOD-03-WEB-01b): R1, the code (L3's flow, GAP-MOD03-84), R3, R4.
  | { kind: 'resetStart'; email?: string | undefined; notice?: string | undefined }
  | { kind: 'resetCode'; email: string; sent: ResetCode }
  | { kind: 'resetPassword'; token: string }
  | { kind: 'resetDone' }
  // Google and Apple (MOD-03-WEB-01c): S1·E, S2, and S2's "Email me a code instead".
  | { kind: 'notLinked'; provider: Provider }
  | { kind: 'linkAccount'; link: PendingLink; notice?: string | undefined }
  | { kind: 'linkCode'; link: PendingLink; sent: SentCode };

/** A provider identity waiting to be linked to the account it names (S2, rule 16). */
export interface PendingLink {
  provider: Provider;
  token: string;
  emailHint: string;
}

/** A reset code sent by `POST /v1/auth/password/reset/start`. */
export interface ResetCode {
  resendAt: string;
  expiresAt: string;
}

/** What a successful sign-in hands over. */
export interface Signed {
  accessToken: string;
  accountStatus: AccountStatus;
}
