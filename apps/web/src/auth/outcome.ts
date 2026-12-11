import type { Signed, Step } from './steps';
import type { AccountStatus, CodeChannel } from '../lib/sign-in';
import type { Provider } from '../lib/oauth';

/**
 * What a sign-in answers, for every way in (password, Google, Apple, a link): signed in, or a
 * further step. The web app runs in cookie mode, so a signed-in answer carries the access token
 * only (TRX-145).
 */
export type Answer =
  | {
      status: 'signed_in';
      access_token: string;
      account_status: Exclude<AccountStatus, 'deleted'>;
    }
  | { status: 'device_confirmation_required'; pending_token: string; channels: CodeChannel[] }
  | { status: 'link_required'; link_token: string; email_hint: string }
  | { status: 'not_linked' }
  | { status: 'account_exists' };

export type Outcome = { signed: Signed } | { step: Step } | { unexpected: true };

export const outcomeOf = (answer: Answer, provider?: Provider): Outcome => {
  switch (answer.status) {
    case 'signed_in':
      return { signed: { accessToken: answer.access_token, accountStatus: answer.account_status } };
    case 'device_confirmation_required':
      return {
        step: {
          kind: 'confirmDevice',
          pending: { token: answer.pending_token, channels: answer.channels },
        },
      };
    case 'link_required':
      return provider
        ? {
            step: {
              kind: 'linkAccount',
              link: { provider, token: answer.link_token, emailHint: answer.email_hint },
            },
          }
        : { unexpected: true };
    case 'not_linked':
      return provider ? { step: { kind: 'notLinked', provider } } : { unexpected: true };
    // A sign-in never asks to sign up, so `account_exists` (OB4) cannot answer it.
    case 'account_exists':
      return { unexpected: true };
  }
};
