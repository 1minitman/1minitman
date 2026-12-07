// @ts-check
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, envField } from 'astro/config';
import { loadEnv } from 'vite';
import securityHeaders from './integrations/security-headers.mjs';
import serviceWorker from './integrations/service-worker.mjs';

// One env file for the whole repo: <root>/.env.development (see .env.example).
const envDir = new URL('../..', import.meta.url).pathname;
const env = loadEnv(
  process.env.NODE_ENV === 'production' ? 'production' : 'development',
  envDir,
  'PUBLIC_',
);

const apiUrl = process.env.PUBLIC_API_URL ?? env.PUBLIC_API_URL;

export default defineConfig({
  site: process.env.PUBLIC_SITE_URL ?? env.PUBLIC_SITE_URL ?? 'https://1minitman.com',
  output: 'static',
  // No inline code, so the Content-Security-Policy needs no nonce (GAP-MOD00-47): every
  // stylesheet is a file, and so is every script however small (assetsInlineLimit below).
  build: { inlineStylesheets: 'never' },
  integrations: [
    securityHeaders({
      apiUrl,
      allowedInlineScripts: [new URL('./src/inline/theme-init.js', import.meta.url)],
      // [WEB §3.12], DN-22: security@ is an alias into the privacy mailbox.
      // W39: the server-error page renders with nothing else reachable, so its CSS is inline.
      selfContainedPages: ['500.html'],
      securityContact: 'mailto:security@1minitman.com',
    }),
    // W38: the offline page of each locale and the legal pages, kept for offline use.
    serviceWorker({
      source: new URL('./src/sw/sw.js', import.meta.url),
      // Set `remove: true` and deploy to take the worker off every device (docs/USAGE.md).
      removal: new URL('./src/sw/sw-remove.js', import.meta.url),
      remove: false,
      locales: ['', '/pcm', '/fr'],
      offlinePath: '/offline',
      keepPaths: ['/terms', '/privacy', '/guidelines'],
      // The Latin file of the one font; other scripts load from the network when needed.
      fonts: /manrope-latin-wght-normal/,
    }),
  ],
  server: { port: 4321 },
  // English at the root, /pcm/... and /fr/... beside it (website spec DN-11). Never auto-redirect.
  i18n: {
    defaultLocale: 'en',
    locales: ['en', 'pcm', 'fr'],
    routing: { prefixDefaultLocale: false, redirectToDefaultLocale: false },
  },
  // Validated at build time. Only variables declared here exist in pages, and only the
  // `client` + `public` ones may reach the browser. Nothing secret belongs in a static site.
  env: {
    schema: {
      PUBLIC_API_URL: envField.string({ context: 'client', access: 'public', url: true }),
    },
    validateSecrets: true,
  },
  vite: { envDir, plugins: [tailwindcss()], build: { assetsInlineLimit: 0 } },
});
