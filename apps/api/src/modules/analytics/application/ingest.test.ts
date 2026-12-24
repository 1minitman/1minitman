import type { EventIn } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import { createLogger } from '../../../platform/logger';
import type { ScreenedEvent } from '../domain/events';
import type { BatchLimit, EventStore, MemberEventContext, SeenEvents } from '../domain/ports';
import { createEventIngest } from './ingest';

/** The seen-ids port in memory: what Redis does, without Redis. */
const createMemorySeenEvents = (): SeenEvents & { keys(): string[] } => {
  const seen = new Set<string>();
  return {
    claim(memberId, ids) {
      const fresh = new Set(ids.filter((id) => !seen.has(`${memberId}:${id}`)));
      for (const id of fresh) seen.add(`${memberId}:${id}`);
      return Promise.resolve(fresh);
    },
    release(memberId, ids) {
      for (const id of ids) seen.delete(`${memberId}:${id}`);
      return Promise.resolve();
    },
    keys: () => [...seen],
  };
};
const fixedBatchLimit = (max: number | null): BatchLimit => ({ max: () => Promise.resolve(max) });

const MEMBER = {
  memberId: '01936f8e-0000-7000-8000-000000000001',
  sessionId: '01936f8e-0000-7000-8000-000000000002',
  clientKind: 'app' as const,
};
const CONTEXT: MemberEventContext = {
  platform: 'ios',
  appVersion: '1.0.0',
  locale: 'en',
  country: 'NG',
  plan: 'free',
};
let n = 0;
const event = (name = 'd1.reaction.like'): EventIn => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  name,
  occurred_at: '2026-12-10T11:00:00.000Z',
});

const storeWith = (consent: boolean, fail = false) => {
  const written: { memberId: string; context: MemberEventContext; events: ScreenedEvent[] }[] = [];
  const store: EventStore = {
    hasConsent: () => Promise.resolve(consent),
    contextOf: () => Promise.resolve(CONTEXT),
    insert: (_tx, memberId, context, events) => {
      if (fail) return Promise.reject(new Error('write failed'));
      written.push({ memberId, context, events: [...events] });
      return Promise.resolve(events.length);
    },
  };
  return { store, written };
};

const ingestWith = (
  opts: { consent?: boolean; max?: number | null; seen?: SeenEvents; fail?: boolean } = {},
) => {
  const { store, written } = storeWith(opts.consent ?? true, opts.fail);
  const seen = opts.seen ?? createMemorySeenEvents();
  const ingest = createEventIngest({
    store,
    seen,
    limit: fixedBatchLimit(opts.max === undefined ? 50 : opts.max),
    inMemberTx: (_memberId, fn) => fn({} as Tx),
    logger: createLogger('error'),
    now: () => new Date('2026-12-10T12:00:00.000Z'),
  });
  return { ingest, written, seen };
};

const problemType = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error instanceof ProblemError ? error.code : 'other';
  }
  return 'none';
};

describe('POST /v1/events, the service', () => {
  test('a consented batch is written with the server context', async () => {
    const { ingest, written } = ingestWith();
    expect(await ingest.ingest(MEMBER, [event(), event('d8.view')])).toEqual({
      accepted: 2,
      dropped: 0,
    });
    expect(written[0]).toMatchObject({ memberId: MEMBER.memberId, context: CONTEXT });
  });

  test('no consent writes nothing and drops every event (rule 1)', async () => {
    const { ingest, written, seen } = ingestWith({ consent: false });
    expect(await ingest.ingest(MEMBER, [event(), event()])).toEqual({ accepted: 0, dropped: 2 });
    expect(written).toEqual([]);
    expect((seen as ReturnType<typeof createMemorySeenEvents>).keys()).toEqual([]);
  });

  test('site and server names are refused, the rest stored', async () => {
    const { ingest, written } = ingestWith();
    const counts = await ingest.ingest(MEMBER, [
      event('page_view'),
      event('trial.refused_duplicate'),
      event(),
    ]);
    expect(counts).toEqual({ accepted: 1, dropped: 2 });
    expect(written[0]?.events.map((e) => e.name)).toEqual(['d1.reaction.like']);
  });

  test('a retried batch is written once (rule 8)', async () => {
    const { ingest, written } = ingestWith();
    const batch = [event(), event()];
    expect(await ingest.ingest(MEMBER, batch)).toEqual({ accepted: 2, dropped: 0 });
    expect(await ingest.ingest(MEMBER, batch)).toEqual({ accepted: 0, dropped: 2 });
    expect(written).toHaveLength(1);
  });

  test('a batch with only dropped events writes nothing', async () => {
    const { ingest, written } = ingestWith();
    expect(await ingest.ingest(MEMBER, [event('d1.unknown')])).toEqual({ accepted: 0, dropped: 1 });
    expect(written).toEqual([]);
  });

  test('a failed write forgets the ids, so the retry is stored', async () => {
    const seen = createMemorySeenEvents();
    const batch = [event()];
    expect(await problemType(ingestWith({ seen, fail: true }).ingest.ingest(MEMBER, batch))).toBe(
      'other',
    );
    expect(seen.keys()).toEqual([]);
    expect(await ingestWith({ seen }).ingest.ingest(MEMBER, batch)).toEqual({
      accepted: 1,
      dropped: 0,
    });
  });

  test('the write error surfaces even when forgetting the ids fails too; real clock', async () => {
    const { store } = storeWith(true, true);
    const flaky: SeenEvents = {
      claim: (_member, ids) => Promise.resolve(new Set(ids)),
      release: () => Promise.reject(new Error('redis gone')),
    };
    const ingest = createEventIngest({
      store,
      seen: flaky,
      limit: fixedBatchLimit(50),
      inMemberTx: (_memberId, fn) => fn({} as Tx),
      logger: createLogger('error'),
    });
    await expect(ingest.ingest(MEMBER, [event()])).rejects.toThrow('write failed');
  });

  test('Redis down: 503 and nothing written (TRX-173)', async () => {
    const down: SeenEvents = {
      claim: () => Promise.reject(new ProblemError('dependency_unavailable')),
      release: () => Promise.resolve(),
    };
    const { ingest, written } = ingestWith({ seen: down });
    expect(await problemType(ingest.ingest(MEMBER, [event()]))).toBe('dependency_unavailable');
    expect(written).toEqual([]);
  });

  test('no batch maximum set: 503 (GAP-MOD18-18)', async () => {
    const { ingest, written } = ingestWith({ max: null });
    expect(await problemType(ingest.ingest(MEMBER, [event()]))).toBe('dependency_unavailable');
    expect(written).toEqual([]);
  });

  test('more events than the maximum: 422 on events', async () => {
    const { ingest } = ingestWith({ max: 2 });
    try {
      await ingest.ingest(MEMBER, [event(), event(), event()]);
      throw new Error('accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('validation');
      expect(JSON.stringify((error as ProblemError).details)).toContain('out_of_range');
    }
    expect(await ingest.ingest(MEMBER, [event(), event()])).toEqual({ accepted: 2, dropped: 0 });
  });

  test('rule 2: a withdrawal counts from the next request; nothing caches the consent', async () => {
    let consent = true;
    const written: unknown[] = [];
    const ingest = createEventIngest({
      store: {
        hasConsent: () => Promise.resolve(consent),
        contextOf: () => Promise.resolve(CONTEXT),
        insert: (_tx, _memberId, _context, events) => {
          written.push(...events);
          return Promise.resolve(events.length);
        },
      },
      seen: createMemorySeenEvents(),
      limit: fixedBatchLimit(50),
      inMemberTx: (_memberId, fn) => fn({} as Tx),
      logger: createLogger('error'),
    });
    expect(await ingest.ingest(MEMBER, [event()])).toEqual({ accepted: 1, dropped: 0 });
    consent = false;
    expect(await ingest.ingest(MEMBER, [event()])).toEqual({ accepted: 0, dropped: 1 });
    consent = true;
    expect(await ingest.ingest(MEMBER, [event()])).toEqual({ accepted: 1, dropped: 0 });
    expect(written.length).toBe(2);
  });

  test('rule 5: an unknown name is dropped, the request succeeds, and the drop is counted in the log line', async () => {
    const lines: { message: string; fields?: Record<string, unknown> }[] = [];
    const recording = {
      ...createLogger('error'),
      info: (message: string, fields?: Record<string, unknown>) => lines.push({ message, fields }),
    };
    const { store, written } = storeWith(true);
    const ingest = createEventIngest({
      store,
      seen: createMemorySeenEvents(),
      limit: fixedBatchLimit(50),
      inMemberTx: (_memberId, fn) => fn({} as Tx),
      logger: recording,
    });
    expect(await ingest.ingest(MEMBER, [event(), event('zz.not.registered')])).toEqual({
      accepted: 1,
      dropped: 1,
    });
    expect(written[0]!.events.map((e) => e.name)).toEqual(['d1.reaction.like']);
    expect(lines).toEqual([
      { message: 'analytics.events', fields: { accepted: 1, dropped: { unknown_name: 1 } } },
    ]);
  });

  test('rule 7: who, where and on what the client says is ignored; the server’s context is written', async () => {
    const { ingest, written } = ingestWith();
    const forged = {
      ...event(),
      user_id: '01936f8e-0000-7000-8000-0000000000ff',
      platform: 'web',
      app_version: '9.9.9',
      locale: 'fr',
      country: 'GH',
      plan: 'gold',
      screen_code: 'zz',
      received_at: '2020-01-01T00:00:00.000Z',
    } as EventIn;
    expect(await ingest.ingest(MEMBER, [forged])).toEqual({ accepted: 1, dropped: 0 });
    expect(written[0]!.memberId).toBe(MEMBER.memberId);
    expect(written[0]!.context).toEqual(CONTEXT);
    const stored = written[0]!.events[0]!;
    expect(stored.screenCode).toBe('d1');
    expect(Object.keys(stored).sort()).toEqual(
      ['id', 'name', 'occurredAt', 'properties', 'screenCode', 'sessionId'].sort(),
    );
  });
});
