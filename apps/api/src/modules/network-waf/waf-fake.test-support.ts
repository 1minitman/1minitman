import type { StoredWafStatus, WafReader, WafSnapshot, WafStatusCache } from './application/ports';
import { WafUnavailableError } from './application/ports';
import { PLACEHOLDER_WAF_SNAPSHOT } from './infrastructure/placeholder-waf';

// Test support (P-1120): a recording WAF reader and an in-memory status cache. Never imported by
// `main.ts`.

export interface FakeWafReader extends WafReader {
  /** Every call made, by method name. */
  calls: string[];
  /** While set, every read fails as Cloudflare unreachable. */
  unreachable: boolean;
  /** While set, every read never answers (until its signal aborts). */
  hang: boolean;
  snapshot: WafSnapshot;
}

export const fakeWafReader = (snapshot: WafSnapshot = PLACEHOLDER_WAF_SNAPSHOT): FakeWafReader => {
  const fake: FakeWafReader = {
    calls: [],
    unreachable: false,
    hang: false,
    snapshot: structuredClone(snapshot),
    async wafStatus(signal) {
      fake.calls.push('wafStatus');
      if (fake.unreachable) throw new WafUnavailableError('unreachable');
      if (fake.hang) {
        await new Promise<never>((_, reject) =>
          signal?.addEventListener('abort', () => reject(new WafUnavailableError('timeout'))),
        );
      }
      return structuredClone(fake.snapshot);
    },
  };
  return fake;
};

export const memoryWafStatusCache = (
  initial: StoredWafStatus | null = null,
): WafStatusCache & { value: StoredWafStatus | null; broken: boolean } => {
  const cache = {
    value: initial,
    broken: false,
    async get() {
      if (cache.broken) throw new Error('redis down');
      return cache.value;
    },
    async set(value: StoredWafStatus) {
      if (cache.broken) throw new Error('redis down');
      cache.value = value;
    },
  };
  return cache;
};
