import { CloudflareRefusedError, CloudflareUnavailableError } from './cloudflare';
import type {
  EdgeSecurityEvent,
  SecurityEventsPage,
  SecurityEventsPort,
  SecurityEventsQuery,
} from './security-events';

// Test support (P-1121): a stand-in for Cloudflare's security events that records every read. It
// serves the events of a window oldest first, in pages, can fail the next read or be unreachable.
// Never imported by `main.ts`.

export type FakeEventsFailure = 'rate_limited' | 'server' | 'timeout' | 'unauthorized';

export interface FakeSecurityEvents extends SecurityEventsPort {
  /** Every read: `since..until@cursor`. */
  calls: string[];
  /** The events Cloudflare holds. */
  events: EdgeSecurityEvent[];
  /** While set, every read fails as unreachable. */
  unreachable: boolean;
  /** The next read fails so. */
  failNext(kind: FakeEventsFailure, retryAfterSeconds?: number): void;
}

export const fakeSecurityEvents = (events: EdgeSecurityEvent[] = []): FakeSecurityEvents => {
  const failures: { kind: FakeEventsFailure; retryAfterSeconds?: number }[] = [];
  const fake: FakeSecurityEvents = {
    calls: [],
    events,
    unreachable: false,
    failNext(kind, retryAfterSeconds) {
      failures.push({ kind, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) });
    },
    async listSecurityEvents(query: SecurityEventsQuery): Promise<SecurityEventsPage> {
      fake.calls.push(
        `${query.since.toISOString()}..${query.until.toISOString()}@${query.cursor ?? ''}`,
      );
      if (fake.unreachable) throw new CloudflareUnavailableError('unreachable');
      const failure = failures.shift();
      if (failure?.kind === 'unauthorized') throw new CloudflareRefusedError('unauthorized');
      if (failure) throw new CloudflareUnavailableError(failure.kind, failure.retryAfterSeconds);
      const window = fake.events
        .filter((e) => e.occurredAt > query.since && e.occurredAt <= query.until)
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
      const from = query.cursor ? Number(query.cursor) : 0;
      const page = window.slice(from, from + query.limit);
      const next = from + query.limit < window.length ? String(from + query.limit) : undefined;
      return { events: page, ...(next ? { next } : {}) };
    },
  };
  return fake;
};
