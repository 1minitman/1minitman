import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import spaSecurityHeaders from '../../scripts/spa-security-headers.mjs';
import { adminSecurityHeaders } from './deploy/security-headers';
import packageJson from './package.json' with { type: 'json' };

export default defineConfig({
  // One env file for the whole repo: <root>/.env.development (see .env.example).
  envDir: '../..',
  define: { __APP_VERSION__: JSON.stringify(packageJson.version) },
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    // dist/_headers: the console's security headers and policy (P-1115).
    spaSecurityHeaders(adminSecurityHeaders),
  ],
  server: {
    port: 5173,
    strictPort: true,
    // The console calls /admin/v1 on its own origin (the session cookie is SameSite=Strict).
    // Locally the dev server forwards the path to the API; hosted, the edge does.
    proxy: { '/admin/v1': 'http://localhost:4000' },
  },
  preview: { port: 5173, strictPort: true },
});
