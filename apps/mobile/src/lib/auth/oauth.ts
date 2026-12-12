import {
  CodeSentSchema,
  OAuthLinkResponseSchema,
  OAuthSignInResponseSchema,
} from '@1minitman/contracts';
import { parseResponse } from '../api';
import { signInDevice } from './device';
import { unsignedApi } from './session';
import {
  signedInFrom,
  type CodeChannel,
  type CodeSent,
  type ConfirmDevice,
  type SignedInResult,
} from './sign-in';

/**
 * Google and Apple sign-in on the phone (MOD-03-MOB-04; boards S1, S2, S1·E): the calls before a
 * session exists. The provider's own sheet gives an id token (`ProviderToken`); the API decides
 * what it means: signed in, a new device to confirm (L2), an account to link first (S2), or no
 * account (S1·E). Nothing is linked until the member proves the account (rule 16).
 */

export type Provider = 'google' | 'apple';

/** What the provider's sheet gave: its id token, the raw nonce it was asked for, Apple's name. */
export interface ProviderToken {
  idToken: string;
  nonce: string;
  name?: { first?: string; last?: string };
}

/** S2: the account the provider's e-mail belongs to, to prove before it is linked. */
export interface LinkRequired {
  kind: 'link_required';
  linkToken: string;
  expiresAt: string;
  emailHint: string;
  proofs: ('password' | 'code')[];
}

export type ProviderResult = SignedInResult | ConfirmDevice | LinkRequired | { kind: 'not_linked' };

export interface OAuthCalls {
  signIn: (
    provider: Provider,
    token: ProviderToken,
    options?: { intent?: 'sign_in' | 'sign_up'; locale?: string },
  ) => Promise<ProviderResult>;
  startLinkCode: (linkToken: string) => Promise<CodeSent>;
  link: (
    linkToken: string,
    proof: { password: string } | { code: string },
  ) => Promise<SignedInResult | ConfirmDevice>;
}

type Post = (path: string, init: { body: unknown }) => Promise<{ data?: unknown }>;

type SessionAnswer =
  | Parameters<typeof signedInFrom>[0]
  | {
      status: 'device_confirmation_required';
      pending_token: string;
      pending_token_expires_at: string;
      channels: CodeChannel[];
    };

/** A signed-in or confirm-the-device answer, as the screens take it. */
const sessionFrom = (answer: SessionAnswer): SignedInResult | ConfirmDevice =>
  'pending_token' in answer
    ? {
        kind: 'confirm_device',
        pendingToken: answer.pending_token,
        pendingExpiresAt: answer.pending_token_expires_at,
        channels: answer.channels,
      }
    : signedInFrom(answer);

export const createOAuthCalls = (post: Post, device = signInDevice): OAuthCalls => ({
  signIn: async (provider, token, options = {}) => {
    const intent = options.intent ?? 'sign_in';
    const { data } = await post(`/v1/auth/oauth/${provider}`, {
      body: {
        id_token: token.idToken,
        nonce: token.nonce,
        intent,
        ...(token.name ? { name: token.name } : {}),
        ...(intent === 'sign_up' && options.locale ? { locale: options.locale } : {}),
        ...(await device()),
      },
    });
    const answer = parseResponse(OAuthSignInResponseSchema, data);
    switch (answer.status) {
      case 'link_required':
        return {
          kind: 'link_required',
          linkToken: answer.link_token,
          expiresAt: answer.link_token_expires_at,
          emailHint: answer.email_hint,
          proofs: answer.proofs,
        };
      case 'not_linked':
        return { kind: 'not_linked' };
      // OB4: the identity already has an account, which this signs in (rule 18).
      case 'account_exists':
        return sessionFrom(answer.session as SessionAnswer);
      default:
        return sessionFrom(answer as SessionAnswer);
    }
  },
  startLinkCode: async (linkToken) => {
    const { data } = await post('/v1/auth/oauth/link/start', { body: { link_token: linkToken } });
    return parseResponse(CodeSentSchema, data);
  },
  link: async (linkToken, proof) => {
    const { data } = await post('/v1/auth/oauth/link', {
      body: { link_token: linkToken, ...proof },
    });
    return sessionFrom(parseResponse(OAuthLinkResponseSchema, data) as SessionAnswer);
  },
});

/** The app's calls, on the unsigned member client. */
export const oauthCalls = createOAuthCalls((path, init) =>
  (unsignedApi.POST as unknown as Post)(path, init),
);

/**
 * Where a provider's id token comes from: the provider's own sheet, through its SDK (P-0364).
 * Null when the member closed the sheet. Injected, so the screens are tested without the SDKs.
 */
export type ProviderTokenSource = (provider: Provider) => Promise<ProviderToken | null>;
