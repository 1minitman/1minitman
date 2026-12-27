import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import packageJson from './package.json' with { type: 'json' };

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(packageJson.version) },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test-support/setup.ts'],
    // deploy/: the security headers the build writes into dist/_headers (P-1115).
    include: ['src/**/*.test.{ts,tsx}', 'deploy/**/*.test.ts'],
    env: { VITE_API_URL: 'http://localhost:4000', VITE_APP_ENV: 'local' },
    css: false,
    coverage: {
      provider: 'v8',
      // Unit tests cover the console's own logic. Routes, the shell and the design gallery
      // are exercised in a real browser by Playwright (e2e/), which v8 coverage does not see.
      include: ['src/lib/**/*.{ts,tsx}'],
      // `sentry.ts` and `telemetry.ts` start and feed the SDK: what leaves the browser is tested
      // by Playwright against a build with a DSN (e2e/error-reporting.spec.ts), as the web app's.
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/lib/api.ts',
        'src/lib/sentry.ts',
        'src/lib/telemetry.ts',
      ],
      reporter: ['text-summary'],
      // Floors of 1MM-STD-01 section 4.1 for apps/admin (lines / branches).
      thresholds: { lines: 70, branches: 65 },
    },
  },
});
