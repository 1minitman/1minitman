import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { signIn as credentialSignIn } from 'react-native-credentials-manager';
import { env } from '../env';

/** What Google sign-in needs on each platform (G1, MOD-03-MOB-04). */
export interface GoogleSignInConfig {
  /** The id token's audience on Android (Credential Manager's `serverClientId`). */
  webClientId: string;
  /** iOS only: the OAuth client the browser flow signs in with. */
  iosClientId?: string;
}

/**
 * Google sign-in's settings for this platform, or null when the build has none: the Google
 * buttons are then not shown (GAP-MOD03-105, PLACEHOLDER). Android needs the web client id; iOS
 * needs its own client id too.
 */
export const googleSignInConfig = (
  platform: string,
  ids: { googleWebClientId?: string; googleIosClientId?: string } = env,
): GoogleSignInConfig | null => {
  const { googleWebClientId: webClientId, googleIosClientId: iosClientId } = ids;
  if (!webClientId) return null;
  if (platform === 'ios') return iosClientId ? { webClientId, iosClientId } : null;
  return { webClientId };
};

/** The iOS client id reversed: the URL scheme Google redirects to (same rule as app.config.ts). */
export const googleIosRedirectScheme = (iosClientId: string): string | null => {
  const suffix = '.apps.googleusercontent.com';
  return iosClientId.endsWith(suffix)
    ? `com.googleusercontent.apps.${iosClientId.slice(0, -suffix.length)}`
    : null;
};

export type GoogleIdTokenResult = { idToken: string } | { cancelled: true };

const GOOGLE_DISCOVERY = {
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
};

/**
 * iOS: Google's OpenID code flow in the system browser, with PKCE. Our `nonce` goes into the
 * authorisation request, so the id token from the code exchange carries it (GAP-MOD03-27).
 */
export const iosGoogleIdToken = async (
  config: GoogleSignInConfig,
  nonce: string,
  auth: Pick<typeof AuthSession, 'AuthRequest' | 'exchangeCodeAsync'> = AuthSession,
): Promise<GoogleIdTokenResult> => {
  const clientId = config.iosClientId;
  const scheme = clientId ? googleIosRedirectScheme(clientId) : null;
  if (!clientId || !scheme) throw new Error('Google sign-in needs an iOS client id');
  const redirectUri = `${scheme}:/oauthredirect`;
  const request = new auth.AuthRequest({
    clientId,
    redirectUri,
    scopes: ['openid', 'email', 'profile'],
    responseType: AuthSession.ResponseType.Code,
    usePKCE: true,
    extraParams: { nonce },
  });
  const result = await request.promptAsync(GOOGLE_DISCOVERY);
  if (result.type !== 'success') return { cancelled: true };
  const code = result.params.code;
  if (!code || !request.codeVerifier) throw new Error('Google sign-in returned no code');
  const tokens = await auth.exchangeCodeAsync(
    { clientId, code, redirectUri, extraParams: { code_verifier: request.codeVerifier } },
    GOOGLE_DISCOVERY,
  );
  if (!tokens.idToken) throw new Error('Google sign-in returned no id token');
  return { idToken: tokens.idToken };
};

/**
 * Android: Credential Manager's Google sign-in (react-native-credentials-manager), with our
 * `nonce` and the web client as the audience. A sign-in the member dismissed comes back as an
 * error naming a cancellation; that is `{ cancelled: true }`, anything else is thrown.
 */
export const androidGoogleIdToken = async (
  config: GoogleSignInConfig,
  nonce: string,
  signIn: typeof credentialSignIn = credentialSignIn,
): Promise<GoogleIdTokenResult> => {
  try {
    const credential = await signIn(['google-signin'], {
      googleSignIn: {
        serverClientId: config.webClientId,
        nonce,
        autoSelectEnabled: false,
        filterByAuthorizedAccounts: false,
      },
    });
    return { idToken: credential.idToken };
  } catch (error) {
    if (error instanceof Error && /cancel/i.test(error.message)) return { cancelled: true };
    throw error;
  }
};

/**
 * Google's id token for this device, carrying `nonce` (the raw nonce the API checks,
 * GAP-MOD03-27). Throws when the build has no Google settings (callers hide the button first:
 * `googleSignInConfig`). The one place a Google sign-in library is called: swapping one is
 * this file only.
 */
export const googleIdToken = async (
  {
    nonce,
    platform,
    ids,
  }: {
    nonce: string;
    platform: string;
    /** The build's client ids by default. */
    ids?: { googleWebClientId?: string; googleIosClientId?: string };
  },
  flows: { ios: typeof iosGoogleIdToken; android: typeof androidGoogleIdToken } = {
    ios: iosGoogleIdToken,
    android: androidGoogleIdToken,
  },
): Promise<GoogleIdTokenResult> => {
  const config = ids ? googleSignInConfig(platform, ids) : googleSignInConfig(platform);
  if (!config) throw new Error('Google sign-in is not set up in this build');
  return platform === 'ios' ? flows.ios(config, nonce) : flows.android(config, nonce);
};

// Completes the browser session when the app is opened from Google's redirect (expo-web-browser).
WebBrowser.maybeCompleteAuthSession();
