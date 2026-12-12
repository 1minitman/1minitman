import { env } from '../env';

/** What `GoogleSignin.configure` needs (G1, MOD-03-MOB-04). */
export interface GoogleSignInConfig {
  /** The id token's audience on Android; the API accepts it (GOOGLE_OAUTH_WEB_CLIENT_ID). */
  webClientId: string;
  /** iOS only. */
  iosClientId?: string;
}

/**
 * Google sign-in's settings for this platform, or null when the build has none: the Google
 * buttons are then not shown (GAP-MOD03-105, PLACEHOLDER). Android needs the web client id; iOS
 * needs its own client id too, and the matching URL scheme from app.config.ts.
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
