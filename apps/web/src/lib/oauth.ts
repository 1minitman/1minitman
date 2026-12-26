import type { Locale } from '@1minitman/i18n';

/**
 * Google and Apple sign-in on the web app (MOD-03-WEB-01c). The browser gets an id token from the
 * provider's own script and hands it to `POST /v1/auth/oauth/{google|apple}` with a raw nonce it
 * made for this attempt. The API checks the token's `nonce` claim: Google writes the raw value,
 * Apple its SHA-256 in hex (GAP-MOD03-27), so Apple is given the hash.
 *
 * The client ids come from `GET /v1/config` (`oauth`, TRX-171): an unset id hides its button.
 */

export type Provider = 'google' | 'apple';

export const GOOGLE_SCRIPT = 'https://accounts.google.com/gsi/client';
export const APPLE_SCRIPT =
  'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js';

export interface ClientIds {
  google: string | undefined;
  apple: string | undefined;
}

/** The ids the config gives; anything that is not a non-empty string is unset. */
export const clientIdsOf = (oauth: unknown): ClientIds => {
  const source =
    typeof oauth === 'object' && oauth !== null ? (oauth as Record<string, unknown>) : {};
  const id = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
  return { google: id(source.google_web_client_id), apple: id(source.apple_services_id) };
};

/** 32 random bytes as hex: the raw nonce, 64 characters (the API takes 16 to 128). */
export const rawNonce = (random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>) =>
  Array.from(random(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 in lower-case hex, as the API computes Apple's expected nonce. */
export const sha256Hex = async (value: string, subtle: SubtleCrypto) => {
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/** Loads a provider script once; later calls share the first load. */
const loads = new Map<string, Promise<void>>();
export const loadScript = (src: string, doc: Document = document): Promise<void> => {
  const known = loads.get(src);
  if (known) return known;
  const loading = new Promise<void>((resolve, reject) => {
    const script = doc.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loads.delete(src);
      reject(new Error(`could not load ${src}`));
    };
    doc.head.append(script);
  });
  loads.set(src, loading);
  return loading;
};

/** The parts of Apple's answer the API takes: the token, and the name Apple gives only once. */
export interface AppleAnswer {
  idToken: string;
  name?: { first?: string; last?: string } | undefined;
}

export const appleAnswerOf = (answer: unknown): AppleAnswer | undefined => {
  const source = (typeof answer === 'object' && answer !== null ? answer : {}) as {
    authorization?: { id_token?: unknown };
    user?: { name?: { firstName?: unknown; lastName?: unknown } };
  };
  const idToken = source.authorization?.id_token;
  if (typeof idToken !== 'string' || idToken === '') return undefined;
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 100) : undefined;
  const first = text(source.user?.name?.firstName);
  const last = text(source.user?.name?.lastName);
  return {
    idToken,
    ...(first || last ? { name: { ...(first ? { first } : {}), ...(last ? { last } : {}) } } : {}),
  };
};

/** Apple's popup answers an error object when the person closes it: not a failure to show. */
export const appleCancelled = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { error?: unknown }).error === 'popup_closed_by_user';

/** What the provider handed over, as `oauthSignInBody` needs it. */
export interface ProviderSignIn {
  idToken: string;
  nonce: string;
  name?: { first?: string; last?: string } | undefined;
}

/**
 * The body of `POST /v1/auth/oauth/{google|apple}` for a sign-in. `locale` is the active one
 * (P-1090): a new account is made in the language the member is reading.
 */
export const oauthSignInBody = (token: ProviderSignIn, deviceId: string, locale: Locale) => ({
  id_token: token.idToken,
  nonce: token.nonce,
  intent: 'sign_in' as const,
  device_id: deviceId,
  integrity_token: null,
  locale,
  ...(token.name ? { name: token.name } : {}),
});
