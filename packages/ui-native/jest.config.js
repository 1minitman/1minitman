/** Component tests (1MM-STD-01 section 3.7): Jest with the jest-expo preset. */
module.exports = {
  preset: 'jest-expo',
  // Lets Reanimated and its worklets load without a device (their documented Jest set-up).
  resolver: 'react-native-reanimated/jest/resolver',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  testMatch: ['<rootDir>/src/**/*.test.{ts,tsx}'],
  clearMocks: true,
  // Runs are one-shot here and in CI; the file crawl does not need Watchman installed.
  watchman: false,
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.test.{ts,tsx}', '!src/index.ts'],
  // The floor of 1MM-STD-01 section 4.1 (DEC-004): lines and branches.
  coverageThreshold: { global: { lines: 70, branches: 65 } },
  coverageReporters: ['text-summary', 'lcov'],
};
