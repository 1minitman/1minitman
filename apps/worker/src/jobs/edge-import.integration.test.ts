import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { CloudflareUnavailableError } from '../edge/cloudflare';
import { placeholderSecurityEvents } from '../edge/placeholders';
import type { EdgeSecurityEvent } from '../edge/security-events';
import { fakeSecurityEvents } from '../edge/security-events-fake.test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  addressOf,
  countryOf,
  createEdgeImport,
  EDGE_IMPORT_EXPIRE_SECONDS,
  EDGE_IMPORT_JOB,
  importEdgeEvents,
  pathOnly,
} from './edge-import';

// edge.import (P-1121, TRX-895) on PostgreSQL: Cloudflare's events stored once each, as a prefix,
// a user-agent family and a path without its query. Each test reads its own instant in 2027, later
// than every earlier test's (the window starts from the newest imported event); rows go at the end.

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

describe('the reductions before storage', () => {
  test('P-1355: an address is kept only as inet takes it', () => {
    expect(addressOf('198.51.100.7')).toBe('198.51.100.7');
    expect(addressOf('2001:db8::1')).toBe('2001:db8::1');
    for (const bad of ['fe80::1%eth0', '999.1.1.1', '1.2.3', 'unknown', '', undefined]) {
      expect(addressOf(bad)).toBeNull();
    }
  });

  test('a path loses its query string and fragment; a country is two letters, XX and T1 none', () => {
    expect(pathOnly('/v1/me?email=someone%40example.test#x')).toBe('/v1/me');
    expect(pathOnly('/v1/me#frag')).toBe('/v1/me');
    expect(pathOnly('?only=query')).toBeNull();
    expect(pathOnly(undefined)).toBeNull();
    expect(countryOf('ng')).toBe('NG');
    expect([countryOf('XX'), countryOf('T1'), countryOf('NGA'), countryOf('')]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
});

describe.skipIf(!databaseTestsReady)('edge.import', () => {
  let worker: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const logger = recordingLogger();
  let n = 0;
  /** One event of this run, `minutesBefore` the given instant. */
  const event = (at: Date, minutesBefore: number, extra: Partial<EdgeSecurityEvent> = {}) => {
    n += 1;
    return {
      rayId: `p1121-${run}-${n}`,
      occurredAt: new Date(at.getTime() - minutesBefore * 60_000),
      ruleId: `rule-${run}`,
      action: 'block',
      ...extra,
    } satisfies EdgeSecurityEvent;
  };
  const stored = () =>
    worker.sql<
      {
        ray_id: string;
        action: string;
        ip_prefix: string | null;
        country: string | null;
        user_agent_family: string | null;
        path: string | null;
        whole: string;
      }[]
    >`
      SELECT ray_id, action, ip_prefix::text AS ip_prefix, country, user_agent_family, path,
             row_to_json(e)::text AS whole
        FROM edge_security_events e WHERE rule_id = ${`rule-${run}`} ORDER BY occurred_at, ray_id`;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    await worker.sql`DELETE FROM edge_security_events WHERE rule_id = ${`rule-${run}`}`;
    await worker.close();
  });

  test('stores each event reduced: a /24 or /48, a user-agent family, a path without its query', async () => {
    const now = new Date('2027-03-01T12:00:00Z');
    const cf = fakeSecurityEvents([
      event(now, 30, {
        clientIp: '203.0.113.77',
        userAgent: CHROME,
        path: '/v1/me?email=someone%40example.test',
        country: 'ng',
        action: 'managed_challenge',
        asn: 64500,
        host: 'api.example.test',
      }),
      event(now, 20, { clientIp: '2001:db8:aa:bb::7', userAgent: 'curl/8.4.0' }),
      event(now, 10, { clientIp: 'not-an-address', country: 'XX' }),
      event(now, 5, { action: 'bypass' }),
    ]);
    const outcome = await importEdgeEvents(worker, cf, logger, { now });
    expect(outcome).toMatchObject({ read: 4, stored: 3, skipped: 1, more: false });
    const rows = await stored();
    expect(
      rows.map(({ action, ip_prefix, country, user_agent_family, path }) => ({
        action,
        ip_prefix,
        country,
        user_agent_family,
        path,
      })),
    ).toEqual([
      {
        action: 'managed_challenge',
        ip_prefix: '203.0.113.0/24',
        country: 'NG',
        user_agent_family: 'Chrome',
        path: '/v1/me',
      },
      {
        action: 'block',
        ip_prefix: '2001:db8:aa::/48',
        country: null,
        user_agent_family: 'curl',
        path: null,
      },
      { action: 'block', ip_prefix: null, country: null, user_agent_family: 'unknown', path: null },
    ]);
    // Nothing of a full address, a raw user agent or a query string reached the table.
    for (const row of rows) {
      expect(row.whole).not.toContain('203.0.113.77');
      expect(row.whole).not.toContain('2001:db8:aa:bb::7');
      expect(row.whole).not.toContain('someone');
      expect(row.whole).not.toContain('Mozilla');
    }
  });

  test('a second run re-reads the overlap and adds nothing', async () => {
    const now = new Date('2027-03-02T12:00:00Z');
    const cf = fakeSecurityEvents([event(now, 40), event(now, 30), event(now, 20)]);
    const first = await importEdgeEvents(worker, cf, logger, { now });
    const second = await importEdgeEvents(worker, cf, logger, { now });
    // The second run starts 10 minutes before the newest stored event (now − 20 min), so it reads
    // that one event again, and stores nothing.
    expect([first.stored, second.read, second.stored]).toEqual([3, 1, 0]);
  });

  test('the next run reads again from 10 minutes before the newest event, so a late one is kept', async () => {
    const now = new Date('2027-03-03T12:00:00Z');
    const cf = fakeSecurityEvents([event(now, 30), event(now, 1)]);
    expect((await importEdgeEvents(worker, cf, logger, { now })).stored).toBe(2);
    // Reported late: 5 minutes before the newest stored event, after the first run had read.
    cf.events.push(event(now, 6));
    const later = new Date(now.getTime() + 15 * 60_000);
    const next = await importEdgeEvents(worker, cf, logger, { now: later });
    expect(next.stored).toBe(1);
    // The overlap read started 10 minutes before the newest stored event (now − 1 min); the next
    // read starts at that event.
    expect(cf.calls.at(-2)).toStartWith(new Date(now.getTime() - 11 * 60_000).toISOString());
    expect(cf.calls.at(-1)).toStartWith(new Date(now.getTime() - 60_000).toISOString());
  });

  test('pages up to its cap, then the next run goes on from what was stored', async () => {
    const now = new Date('2027-03-04T12:00:00Z');
    const events = Array.from({ length: 25 }, (_, i) => event(now, 100 - i * 3));
    const cf = fakeSecurityEvents(events);
    const first = await importEdgeEvents(worker, cf, logger, { now, pageSize: 10, maxPages: 2 });
    expect(first).toMatchObject({ pages: 2, stored: 20, more: true });
    const second = await importEdgeEvents(worker, cf, logger, { now, pageSize: 10, maxPages: 2 });
    expect(second.stored).toBe(5);
    expect(second.more).toBe(false);
  });

  test('an overlap denser than a run reads does not stop the import (review): new events are stored', async () => {
    const now = new Date('2027-03-20T12:00:00Z');
    // An attack: 30 events in the last 10 minutes, all stored already.
    const dense = Array.from({ length: 30 }, (_, i) => event(now, 9.5 - i * 0.3));
    const cf = fakeSecurityEvents(dense);
    expect((await importEdgeEvents(worker, cf, logger, { now })).stored).toBe(30);
    // Twelve more arrive after them. With 5-event pages and 4 pages a run (one for the overlap),
    // the overlap alone would fill every page; the run still stores the new ones.
    const later = new Date(now.getTime() + 15 * 60_000);
    cf.events.push(...Array.from({ length: 12 }, (_, i) => event(later, 12 - i)));
    const run = await importEdgeEvents(worker, cf, logger, {
      now: later,
      pageSize: 5,
      maxPages: 4,
    });
    expect(run).toMatchObject({ overlapCapped: true, stored: 12, more: false });
  });

  test('an event without a ray id is skipped, so it cannot be stored again every run', async () => {
    const now = new Date('2027-03-21T12:00:00Z');
    const cf = fakeSecurityEvents([event(now, 5, { rayId: '' }), event(now, 4, { rayId: '  ' })]);
    const outcome = await importEdgeEvents(worker, cf, logger, { now });
    expect(outcome).toMatchObject({ read: 2, stored: 0, skipped: 2 });
  });

  test('the placeholder in production: not configured, nothing read or stored, no failure', async () => {
    const before = (await stored()).length;
    const outcome = await importEdgeEvents(
      worker,
      placeholderSecurityEvents('production'),
      logger,
      {
        now: new Date('2027-03-05T12:00:00Z'),
      },
    );
    expect(outcome).toMatchObject({ notConfigured: true, read: 0, stored: 0 });
    expect((await stored()).length).toBe(before);
    // Elsewhere the placeholder has no events.
    const local = await importEdgeEvents(worker, placeholderSecurityEvents('local'), logger, {
      now: new Date('2027-03-05T12:00:00Z'),
    });
    expect(local).toMatchObject({ notConfigured: false, read: 0, stored: 0 });
  });

  test('Cloudflare unreachable or rate-limited: the run throws (pg-boss retries) and stores nothing', async () => {
    const now = new Date('2027-04-01T12:00:00Z');
    const cf = fakeSecurityEvents([event(now, 10)]);
    cf.failNext('rate_limited', 30);
    const failed = await importEdgeEvents(worker, cf, logger, { now }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(CloudflareUnavailableError);
    expect((failed as CloudflareUnavailableError).retryAfterSeconds).toBe(30);
    cf.unreachable = true;
    expect(
      await importEdgeEvents(worker, cf, logger, { now }).catch((e: unknown) => e),
    ).toBeInstanceOf(CloudflareUnavailableError);
    cf.unreachable = false;
    expect((await importEdgeEvents(worker, cf, logger, { now })).stored).toBe(1);
  });

  test('the job: edge.import, expiring before the next 15-minute run', () => {
    const job = createEdgeImport({ events: () => fakeSecurityEvents() });
    expect(job.name).toBe(EDGE_IMPORT_JOB);
    expect(EDGE_IMPORT_EXPIRE_SECONDS).toBeLessThan(15 * 60);
  });
});
