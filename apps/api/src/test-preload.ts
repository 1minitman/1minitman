import { afterAll } from 'bun:test';
import * as contractRouteExports from '@1minitman/contracts/routes';
import { installResponseCheck } from './platform/http/contract-check';
import { CONTRACT_VIOLATIONS } from './surfaces/contract-violations.baseline';
import {
  concludeRun,
  contractRoutes,
  newRecording,
  recordingCheck,
} from './surfaces/response-check.test-support';

/*
 * Loaded before every API test file (bunfig.toml): installs the response check of GAP-MOD19-11
 * (P-0616, TRX-401) and, when the run ends, holds what it saw against the baseline.
 */

const recording = newRecording();
// Only the contracts' own routes are judged; a test's fake route is not an API operation.
installResponseCheck(recordingCheck(recording, contractRoutes(contractRouteExports)));

// A new violation fails every run; a fixed (stale) entry only a full run, which the package's
// `test` script marks (CI runs it). To filter, run `bun test <path>` directly: `pnpm --filter api
// test -- <path>` still sets the full-run flag.
afterAll(() =>
  concludeRun(
    recording,
    CONTRACT_VIOLATIONS,
    process.env.CONTRACT_VIOLATIONS_OUT,
    process.env.CONTRACT_VIOLATIONS_FULL_RUN === '1',
  ),
);
