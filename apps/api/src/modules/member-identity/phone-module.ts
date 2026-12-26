import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { CodePhoneSender } from './application/member-sign-in';
import { createPhoneSignIn, type PhoneSignIn } from './application/phone-sign-in';
import type { SimSwapSignal } from './application/sim-swap';
import type { SmsGate } from './application/sms-gate';
import { createPhoneSignInStore } from './infrastructure/phone-sign-in-store';
import { createSignInStore } from './infrastructure/sign-in-store';
import type { CredentialCore, SignInModule } from './index';
import { postgresDeviceBans } from './infrastructure/device-bans';

export interface PhoneSignInModuleDeps {
  database: Database;
  core: CredentialCore;
  signIn: SignInModule;
  /** Unwired until MOD-11's SMS template (GAP-MOD03-36): both routes answer 503. */
  sender?: CodePhoneSender;
  /** `APP_ENV`: production refuses phone sign-in without a SIM-swap vendor (GAP-MOD03-77). */
  appEnv: string;
  /** `SIM_SWAP_SIGNAL` (rule 15); unset asks nothing. */
  simSwap?: SimSwapSignal;
  /** P-1051 (TRX-827): the country allow-list and SMS caps; absent (tests), none. */
  smsGate?: SmsGate;
  logger: Logger;
}

/** Composes phone sign-in (MOD-03-API-07) on API-01's OTP core and API-04's shared step. */
export const createPhoneSignInModule = (deps: PhoneSignInModuleDeps): PhoneSignIn =>
  createPhoneSignIn({
    database: deps.database,
    store: createPhoneSignInStore(deps.database),
    otp: deps.core.otp,
    integrity: deps.core.integrity,
    deviceBans: postgresDeviceBans(deps.database),
    attempts: createSignInStore(deps.database),
    signInMember: deps.signIn.signInMember,
    appEnv: deps.appEnv,
    logger: deps.logger,
    ...(deps.sender ? { sender: deps.sender } : {}),
    ...(deps.simSwap ? { simSwap: deps.simSwap } : {}),
    ...(deps.smsGate ? { smsGate: deps.smsGate } : {}),
  });
