import { expect, test } from 'bun:test';
import { createBatchLimit } from './batch-limit';

// GAP-MOD18-18: until migration 0032 seeds the key and the owner sets it, there is no maximum,
// so every batch answers 503.
test('no batch maximum is set yet', async () => {
  expect(await createBatchLimit().max()).toBeNull();
});
