import {
  RUNTIME_STYLES,
  type SpaSecurityHeadersOptions,
} from '../../../scripts/spa-security-headers.mjs';

/**
 * The console's response headers (P-1115, TRX-889), written into dist/_headers by the build.
 *
 * - style-src: 'self' and 'unsafe-inline' for the <style> Radix dialogs inject at run time
 *   (RUNTIME_STYLES, scripts/spa-security-headers.mjs). Scripts stay strict.
 * - connect-src: the console calls `/admin/v1` on its own origin (the session cookie is
 *   SameSite=Strict), plus the API host for the few calls made without credentials
 *   (`systemApi`, from `VITE_API_URL`), the Sentry ingest host when `VITE_ADMIN_SENTRY_DSN` is
 *   set, and the R2 endpoint domain (below) for A36's evidence upload, a presigned `PUT` to the
 *   quarantine bucket (P-1479, TRX-1254; the bucket's CORS rule is P-1480).
 * - img-src and media-src: photo, clip and voice previews are links the API presigns on the R2
 *   endpoint (`storage.presignDownload`, path-style: `https://<account>.r2.cloudflarestorage.com`
 *   or a jurisdiction's `https://<account>.<jurisdiction>.r2.cloudflarestorage.com`, R2_ENDPOINT).
 *   The account is an API setting the build does not have, so the source is the R2 endpoint
 *   domain.
 * - Referrer-Policy: no-referrer. Console addresses name members (`/members/<id>`) and nothing
 *   the console calls reads the Referer: the API checks the Origin header, and R2 does not
 *   look at it. Several previews already ask for it on their own (`referrerPolicy`).
 * - Cross-Origin-Opener-Policy: same-origin. The console opens no sign-in popup; the invoice tab
 *   is opened blank (same origin) and its opener cut before it leaves for R2.
 * - Permissions-Policy: everything off. Security keys (WebAuthn) are not on the list and keep
 *   their default, this origin.
 */
export const R2_MEDIA = 'https://*.r2.cloudflarestorage.com';

export const adminSecurityHeaders = (
  env: Readonly<Record<string, string | undefined>>,
): SpaSecurityHeadersOptions => ({
  generator: 'apps/admin/vite.config.ts',
  apiUrl: env.VITE_API_URL || undefined,
  sentryDsn: env.VITE_ADMIN_SENTRY_DSN || undefined,
  extra: { style: [RUNTIME_STYLES], img: [R2_MEDIA], media: [R2_MEDIA], connect: [R2_MEDIA] },
  referrerPolicy: 'no-referrer',
  crossOriginOpenerPolicy: 'same-origin',
});
