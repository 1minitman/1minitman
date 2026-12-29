import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import packageJson from './package.json' with { type: 'json' };

/**
 * Tests of the billing web app (1MM-STD-01 section 3.5). Unit tests of its own rules are tables of
 * inputs and outputs that need no page (`*.test.ts`, in Node). Component tests render a component
 * in jsdom with Testing Library, the API module mocked (`*.test.tsx`; P-1243, REP-011), as the
 * admin console's do. What a person sees end to end and what leaves the browser is tested in a
 * real browser by Playwright (`e2e/`).
 */
export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(packageJson.version) },
  test: {
    env: { VITE_API_URL: 'http://localhost:4000', VITE_APP_ENV: 'local' },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          // deploy/: the security headers the build writes into dist/_headers (P-1115).
          include: ['src/**/*.test.ts', 'deploy/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'components',
          environment: 'jsdom',
          setupFiles: ['./src/test-support/setup.ts'],
          include: ['src/**/*.test.tsx'],
          css: false,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // The rules, and the components that have component tests. The modules left out need a
      // browser or a build to mean anything and are covered by Playwright, which v8 coverage
      // does not see: `env.ts` reads the build's settings, `sentry.ts` and `telemetry.ts` start
      // and feed the SDK, `i18n.ts` and `api.ts` are one call each. Other pages and components
      // are counted once they have a component test.
      include: [
        'src/lib/**/*.ts',
        'src/auth/frame.tsx',
        'src/auth/locked.tsx',
        'src/billing/badge-card.tsx',
        'src/billing/choose-plan.tsx',
      ],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/lib/env.ts',
        'src/lib/sentry.ts',
        'src/lib/telemetry.ts',
        'src/lib/i18n.ts',
        'src/lib/api.ts',
      ],
      reporter: ['text-summary'],
      // Floors of 1MM-STD-01 section 4.1 for apps/web (lines / branches).
      thresholds: { lines: 70, branches: 65 },
    },
  },
});
