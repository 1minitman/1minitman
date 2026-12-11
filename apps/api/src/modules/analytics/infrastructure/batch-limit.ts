import type { BatchLimit, BatchMaxSource } from '../domain/ports';

// `analytics.batch_max_events` (GAP-MOD18-18, TRX-173): the most events one batch may hold, read
// from remote config on each batch (the reader caches it). Migration 0032 seeds it with no value
// (JSON null, "not set"); the owner sets it in the console (TRX-101). A value that is not a whole
// number of at least 1 counts as not set. While it is not set, every batch answers 503: no
// guessed or unbounded limit.
export const BATCH_MAX_KEY = 'analytics.batch_max_events';

export const batchMax = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;

export const createBatchLimit = (config: BatchMaxSource): BatchLimit => ({
  max: async () => batchMax(await config.get(BATCH_MAX_KEY)),
});
