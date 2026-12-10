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
  | { kind: 'locked'; until: string }
  | { kind: 'confirmDevice'; pending: PendingSignIn; notice?: string | undefined }
  | { kind: 'enterCode'; pending: PendingSignIn; sent: SentCode }
  | { kind: 'home'; accountStatus: AccountStatus };

/** What a successful sign-in hands over. */
export interface Signed {
  accessToken: string;
  accountStatus: AccountStatus;
}
