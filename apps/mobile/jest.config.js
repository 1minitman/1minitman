/**
 * Unit and component tests (1MM-STD-01 section 3.7): Jest with the jest-expo preset and React
 * Native Testing Library. Maestro flows are in .maestro/ and run on a simulator.
 */
module.exports = {
  preset: 'jest-expo',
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
  // The floor of 1MM-STD-01 section 4.1 (DEC-004): lines and branches.
  coverageThreshold: { global: { lines: 70, branches: 65 } },
  coverageReporters: ['text-summary', 'lcov'],
};
