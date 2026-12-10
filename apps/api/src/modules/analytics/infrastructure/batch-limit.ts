import type { BatchLimit } from '../domain/ports';

// `analytics.batch_max_events` (GAP-MOD18-18): the most events one batch may hold. The key is
// seeded by migration 0032 with no value (JSON null, "not set") once 0031 has merged
// (coordinator, 10 Dec 2026); until then it is not in the registry, and this reader answers "not
// set". While it is not set, every batch answers 503: no guessed or unbounded limit. The owner
// sets the value in the console (TRX-101).
//
// PLACEHOLDER: the only change when 0032 lands is this file, reading the key through the
// remote-config reader.
export const createBatchLimit = (): BatchLimit => ({
  max: () => Promise.resolve(null),
});
