import {
  RUNTIME_STYLES,
  type SpaSecurityHeadersOptions,
} from '../../../scripts/spa-security-headers.mjs';
import { APPLE_SCRIPT, GOOGLE_SCRIPT } from '../src/lib/oauth';

/**
 * The billing web app's response headers (P-1115, TRX-889), written into dist/_headers by the
 * build.
 *
 * style-src carries 'unsafe-inline' for the <style> Radix dialogs inject at run time
 * (RUNTIME_STYLES, scripts/spa-security-headers.mjs); scripts stay strict.
 *
 * Sign-in with Google and Apple loads each provider's own script (`src/lib/oauth.ts`):
 * - Google Identity Services, as Google's CSP guidance asks
 *   (https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid, "Content
 *   Security Policy"): script-src `https://accounts.google.com/gsi/client`, style-src
 *   `https://accounts.google.com/gsi/style`, frame-src and connect-src
 *   `https://accounts.google.com/gsi/` (the button is an iframe of that path).
 * - Sign in with Apple JS: the script from `https://appleid.cdn-apple.com`; it signs in in a
 *   popup on `https://appleid.apple.com`, which answers by message to this window, so that
 *   origin is in frame-src and connect-src too.
 * - Cross-Origin-Opener-Policy: same-origin-allow-popups. Both sign-ins are popups that answer
 *   their opener; `same-origin` would cut the popup from this window. Google's guidance names
 *   this value for popup mode without FedCM (browsers without FedCM still use the popup).
 *
 * Flutterwave needs nothing: its checkout is a full-page navigation (`window.location.assign`
 * of the API's `checkout_url`), which no directive governs, and it returns by navigation too.
 * Nothing else leaves the origin but the API (`VITE_API_URL`, local by default as the app's own
 * settings) and Sentry's ingest host when `VITE_SENTRY_DSN` is set.
 */
export const GOOGLE_GSI = 'https://accounts.google.com/gsi/';
export const GOOGLE_STYLE = 'https://accounts.google.com/gsi/style';
export const APPLE_ID = 'https://appleid.apple.com';
const LOCAL_API_URL = 'http://localhost:4000';

export const webSecurityHeaders = (
  env: Readonly<Record<string, string | undefined>>,
): SpaSecurityHeadersOptions => ({
  generator: 'apps/web/vite.config.ts',
  apiUrl: env.VITE_API_URL || LOCAL_API_URL,
  sentryDsn: env.VITE_SENTRY_DSN || undefined,
  extra: {
    script: [GOOGLE_SCRIPT, new URL(APPLE_SCRIPT).origin],
    style: [RUNTIME_STYLES, GOOGLE_STYLE],
    frame: [GOOGLE_GSI, APPLE_ID],
    connect: [GOOGLE_GSI, APPLE_ID],
  },
  referrerPolicy: 'strict-origin-when-cross-origin',
  crossOriginOpenerPolicy: 'same-origin-allow-popups',
});
