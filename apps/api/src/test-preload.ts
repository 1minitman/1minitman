import { afterAll } from 'bun:test';
import * as contractRouteExports from '@1minitman/contracts/routes';
import { installJsonbSerializerGuard } from '@1minitman/db/testing/jsonb-serializer-guard';
import { installResponseCheck } from './platform/http/contract-check';
import {
  setRedisCommandTimeoutFallback,
  TEST_REDIS_COMMAND_TIMEOUT_MS,
} from './platform/redis-timeouts';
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

// P-1413 (TRX-1188): a raw postgres() client given JSON text for a json/jsonb parameter throws,
// instead of storing a JSON string (the guard's header says why and how to fix one).
await installJsonbSerializerGuard(import.meta.dir);

// P-1412 (TRX-1187): a query on a pool while a transaction of that pool is open in the same
// context fails the test (packages/db same-pool-guard). `log` or any other value set by the caller
// wins; a pool is guarded when it is created, which is after this line.
process.env.DB_SAME_POOL_GUARD ??= 'throw';

// P-1223 (TRX-997): an adapter built without the live `vendors.redis.command_timeout_ms` waits
// this long in tests, not production's 100 ms, so a loaded machine's slow Redis reply does not
// fail a test about something else. Timeout and fail-closed tests pass their own small timeout.
setRedisCommandTimeoutFallback(TEST_REDIS_COMMAND_TIMEOUT_MS);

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
