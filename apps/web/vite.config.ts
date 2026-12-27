import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import spaSecurityHeaders from '../../scripts/spa-security-headers.mjs';
import { webSecurityHeaders } from './deploy/security-headers';
import packageJson from './package.json' with { type: 'json' };

export default defineConfig({
  // One env file for the whole repo: <root>/.env.development (see .env.example).
  envDir: '../..',
  // VITE_ settings, and the website's public address for the sign-in page's "Create an account".
  envPrefix: ['VITE_', 'PUBLIC_SITE_URL'],
  // This build's version, sent as `X-Client-Version`.
  define: { __APP_VERSION__: JSON.stringify(packageJson.version) },
  plugins: [
    react(),
    tailwindcss(),
    // dist/_headers: the billing web app's security headers and policy (P-1115).
    spaSecurityHeaders(webSecurityHeaders),
  ],
  server: { port: 5174, strictPort: true },
  preview: { port: 5174, strictPort: true },
});
