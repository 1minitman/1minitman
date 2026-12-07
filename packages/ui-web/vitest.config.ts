import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test-support/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    // Styles are not needed to test behaviour and wiring; Playwright covers the rendered look.
    css: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/test-support/**', 'src/index.ts'],
      reporter: ['text-summary'],
      // Floors of 1MM-STD-01 section 4.1 for packages/ui-web (lines / branches).
      thresholds: { lines: 70, branches: 65 },
    },
  },
});
