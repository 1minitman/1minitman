import { defineConfig } from 'vitest/config';

/**
 * Unit tests of the billing web app's own rules (1MM-STD-01 section 3.5): tables of inputs and
 * outputs that need no page. What a person sees and what leaves the browser is tested in a real
 * browser by Playwright (`e2e/`).
 */
export default defineConfig({
  test: {
    environment: 'node',
    // deploy/: the security headers the build writes into dist/_headers (P-1115).
    include: ['src/**/*.test.{ts,tsx}', 'deploy/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // The rules. The modules left out need a browser or a build to mean anything and are
      // covered by Playwright, which v8 coverage does not see: `env.ts` reads the build's
      // settings, `sentry.ts` and `telemetry.ts` start and feed the SDK, `i18n.ts` and `api.ts`
      // are one call each.
      // Pages and components are not counted yet: widen this with the first component test.
      include: ['src/lib/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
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
