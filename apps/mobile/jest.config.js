/**
 * Unit and component tests (1MM-STD-01 section 3.7): Jest with the jest-expo preset and React
 * Native Testing Library. Maestro flows are in .maestro/ and run on a simulator.
 */
const expoPreset = require('jest-expo/jest-preset');

// P-1085: intl-messageformat and its @formatjs parts ship as ES modules only, so Jest compiles
// them like the React Native packages the preset already lets through.
const transformIgnorePatterns = expoPreset.transformIgnorePatterns.map((pattern, index) =>
  index === 0 ? pattern.replace('(?!(.pnpm|', '(?!(.pnpm|intl-messageformat|@formatjs|') : pattern,
);

module.exports = {
  preset: 'jest-expo',
  transformIgnorePatterns,
  setupFiles: ['<rootDir>/jest.setup.ts'],
  // Lets Reanimated and its worklets load without a device (their documented Jest set-up).
  resolver: 'react-native-reanimated/jest/resolver',
  setupFilesAfterEnv: ['<rootDir>/jest.setup-after-env.ts'],
  testMatch: ['<rootDir>/src/**/*.test.{ts,tsx}'],
  moduleNameMapper: { '^@/(.*)$': '<rootDir>/src/$1' },
  clearMocks: true,
  // Runs are one-shot here and in CI; the file crawl does not need Watchman installed.
  watchman: false,
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/*.test.{ts,tsx}',
    // Routes are covered by the Maestro flows; unit tests cover what they are built from.
    '!src/app/**',
  ],
  // Lines and branches. 1MM-STD-01 section 4.1 (DEC-004) sets the floor at 70 / 65; this
  // workspace holds itself to more, so that what is covered now stays covered.
  coverageThreshold: { global: { lines: 90, branches: 85 } },
  coverageReporters: ['text-summary', 'lcov'],
};
