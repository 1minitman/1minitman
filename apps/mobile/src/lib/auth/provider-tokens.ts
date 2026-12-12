import * as AppleAuthentication from 'expo-apple-authentication';
import { CryptoDigestAlgorithm, digestStringAsync, getRandomBytes } from 'expo-crypto';
import { Platform } from 'react-native';
import type { Provider, ProviderToken, ProviderTokenSource } from './oauth';

/**
 * The providers' own sheets on the phone (MOD-03-MOB-04, P-0364's SDKs), as the token source the
 * sign-in screens use. Each sign-in gets a fresh raw nonce (GAP-MOD03-27): the API is sent the raw
 * value, and checks it against the token's `nonce` claim (Apple writes the SHA-256 of what it was
 * given, so Apple is given that hash).
 *
 * Google is not offered yet: the Google SDK of P-0364 cannot put a nonce in its id token, which the
 * API requires (GAP-MOD03-107), so no Google token is asked for until that is settled.
 */

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** A single-use nonce: 32 random bytes as 64 hex characters (the API takes 16 to 128). */
export const rawNonce = (random: (count: number) => Uint8Array = getRandomBytes) => hex(random(32));

/** Apple's own refusal when the member closes its sheet. */
const APPLE_CANCELLED = 'ERR_REQUEST_CANCELED';

/** Apple's sheet: the identity token for a nonce, and the name Apple shares only once (AP2). */
export const appleToken = async (
  apple: Pick<typeof AppleAuthentication, 'signInAsync'> = AppleAuthentication,
  nonce: () => string = rawNonce,
): Promise<ProviderToken | null> => {
  const raw = nonce();
  try {
    const credential = await apple.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
      nonce: await digestStringAsync(CryptoDigestAlgorithm.SHA256, raw),
    });
    if (!credential.identityToken) return null;
    const first = credential.fullName?.givenName ?? undefined;
    const last = credential.fullName?.familyName ?? undefined;
    return {
      idToken: credential.identityToken,
      nonce: raw,
      ...(first || last
        ? { name: { ...(first ? { first } : {}), ...(last ? { last } : {}) } }
        : {}),
    };
  } catch (thrown) {
    if ((thrown as { code?: string }).code === APPLE_CANCELLED) return null;
    throw thrown;
  }
};

/** The token source the screens use: Apple's sheet; no Google token until GAP-MOD03-107. */
export const providerTokens: ProviderTokenSource = (provider) =>
  provider === 'apple' ? appleToken() : Promise.resolve(null);

/**
 * Whether a provider's button may show on this phone: Apple on an iPhone whose system offers Sign
 * in with Apple; Google not until GAP-MOD03-107 is settled.
 */
export const providerAvailable = async (
  provider: Provider,
  platform: string = Platform.OS,
  apple: Pick<typeof AppleAuthentication, 'isAvailableAsync'> = AppleAuthentication,
): Promise<boolean> => {
  if (provider === 'google') return false;
  return platform === 'ios' && (await apple.isAvailableAsync());
};
