import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { CodePhoneSender } from './application/member-sign-in';
import { createPhoneSignIn, type PhoneSignIn } from './application/phone-sign-in';
import { createPhoneSignInStore } from './infrastructure/phone-sign-in-store';
import { createSignInStore } from './infrastructure/sign-in-store';
import type { CredentialCore, SignInModule } from './index';

export interface PhoneSignInModuleDeps {
  database: Database;
  core: CredentialCore;
  signIn: SignInModule;
  /** Unwired until MOD-11's SMS template (GAP-MOD03-36): both routes answer 503. */
  sender?: CodePhoneSender;
  logger: Logger;
}

/** Composes phone sign-in (MOD-03-API-07) on API-01's OTP core and API-04's shared step. */
export const createPhoneSignInModule = (deps: PhoneSignInModuleDeps): PhoneSignIn =>
  createPhoneSignIn({
    database: deps.database,
    store: createPhoneSignInStore(deps.database),
    otp: deps.core.otp,
    integrity: deps.core.integrity,
    attempts: createSignInStore(deps.database),
    signInMember: deps.signIn.signInMember,
    logger: deps.logger,
    ...(deps.sender ? { sender: deps.sender } : {}),
  });
