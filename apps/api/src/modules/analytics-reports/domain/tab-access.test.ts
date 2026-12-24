import { describe, expect, test } from 'bun:test';
import * as contracts from '@1minitman/contracts';
import { TAB_ACCESS, scopesCover, tabAllows } from './tab-access';

// P-0956 (coordinator, 24 Dec 2026): the export route and the scheduled run use one check. The API
// takes it from the contracts package, as the worker does (`exports-scheduled.test.ts` pins the
// worker's side), so neither can keep a copy of its own.
describe('the A34 tab check is the contracts package’s', () => {
  test('the API re-exports the very functions and table', () => {
    expect(tabAllows).toBe(contracts.tabAllows);
    expect(scopesCover).toBe(contracts.scopesCover);
    expect(TAB_ACCESS).toBe(contracts.TAB_ACCESS);
  });
});
