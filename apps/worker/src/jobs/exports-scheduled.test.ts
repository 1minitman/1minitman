import { describe, expect, test } from 'bun:test';
import * as contracts from '@1minitman/contracts';
import { scheduledRunChecks } from './exports-scheduled';

// P-0956 (coordinator, 24 Dec 2026): a scheduled run's creator and recipients pass the same check
// as the export route. The worker takes it from the contracts package, as the API does
// (`apps/api/src/modules/analytics-reports/domain/tab-access.test.ts` pins the API's side).
describe('exports.scheduled uses the export route’s own check', () => {
  test('the very functions the API re-exports', () => {
    expect(scheduledRunChecks.tabAllows).toBe(contracts.tabAllows);
    expect(scheduledRunChecks.scopesCover).toBe(contracts.scopesCover);
  });
});
