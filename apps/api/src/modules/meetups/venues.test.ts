import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import type { VenueListFilter, VenueRow } from './application/venues-ports';
import { containsPattern, distanceKey, venueModeOf, wholeKilometres } from './domain/venues';
import {
  createVenuesSearch,
  mountVenuesRoutes,
  VENUES_PAGE_SIZE,
  venuesCodecs,
  type VenuesReader,
  type VenuesSearch,
} from './index';

// MOD-13-API-02 (P-0549): `GET /v1/venues` with a fake reader. The mode chosen by the query, the
// keyset (a cursor from one mode is refused by another), the view (no member location; distance in
// whole kilometres only in `near`), the query bounds, and 503 without the service. The SQL and its
// plans are proven in venues-store.integration.test.ts.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const id = (n: number) => `0190a5a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const row = (n: number, extra: Partial<VenueRow> = {}): VenueRow => ({
  id: id(n),
  name: `Venue ${String(n).padStart(3, '0')}`,
  area: 'Lekki',
  category: 'cafe',
  busyHoursNote: null,
  latitude: 6.45,
  longitude: 3.4,
  distanceM: null,
  sortKey: `Venue ${String(n).padStart(3, '0')}`,
  ...extra,
});

const fake = (count: number, make: (n: number) => VenueRow = (n) => row(n)) => {
  const calls: { member: string; filter: VenueListFilter; after: unknown; limit: number }[] = [];
  const reader: VenuesReader = {
    list: (member, filter, after, limit) => {
      calls.push({ member, filter, after, limit });
      return Promise.resolve(Array.from({ length: Math.min(count, limit) }, (_, i) => make(i + 1)));
    },
  };
  return { reader, calls };
};

const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
};
const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
} as unknown as Logger;

const appWith = (venues: VenuesSearch | undefined) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountVenuesRoutes(app, { guards, ...(venues ? { venues } : {}) });
  return app;
};
const search = (reader: VenuesReader) => createVenuesSearch({ reader, codecs: venuesCodecs() });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as unknown });

describe('GET /v1/venues', () => {
  test('a page of 20 with a cursor; the next page passes its position, as the caller', async () => {
    const { reader, calls } = fake(50);
    const app = appWith(search(reader));
    const first = await json(await app.request('/v1/venues?category=cafe'));
    const page = first.body as { items: { id: string }[]; next_cursor: string | null };
    expect([first.status, page.items.length, calls[0]?.limit, calls[0]?.member]).toEqual([
      200,
      VENUES_PAGE_SIZE,
      VENUES_PAGE_SIZE + 1,
      ME,
    ]);
    expect(page.next_cursor).toEqual(expect.any(String));
    await app.request(`/v1/venues?category=cafe&cursor=${page.next_cursor}`);
    expect(calls[1]).toMatchObject({
      filter: { mode: 'browse', category: 'cafe' },
      after: { key: row(VENUES_PAGE_SIZE).sortKey, id: id(VENUES_PAGE_SIZE) },
    });
  });

  test('with no limit the page is meetup.venues_page_size, read per request; a limit still wins (P-1007)', async () => {
    const { reader, calls } = fake(50);
    let size = 8;
    const app = appWith(
      createVenuesSearch({ reader, codecs: venuesCodecs(), pageSize: () => size }),
    );
    const first = (await json(await app.request('/v1/venues'))).body as { items: unknown[] };
    size = 3;
    const second = (await json(await app.request('/v1/venues'))).body as { items: unknown[] };
    const asked = (await json(await app.request('/v1/venues?limit=5'))).body as {
      items: unknown[];
    };
    expect([first.items.length, second.items.length, asked.items.length]).toEqual([8, 3, 5]);
    expect(calls.map((call) => call.limit)).toEqual([9, 4, 6]);
  });

  test('the last page has no cursor; limit sets the page size', async () => {
    const { reader, calls } = fake(7);
    const app = appWith(search(reader));
    const all = await json(await app.request('/v1/venues?limit=5'));
    const five = all.body as { items: unknown[]; next_cursor: string | null };
    const rest = await json(await app.request('/v1/venues?limit=10'));
    const seven = rest.body as { items: unknown[]; next_cursor: string | null };
    expect([five.items.length, five.next_cursor === null, calls[0]?.limit]).toEqual([5, false, 6]);
    expect([seven.items.length, seven.next_cursor, calls[1]?.limit]).toEqual([7, null, 11]);
  });

  test('a cursor from one mode is refused by another (422), so a mode change starts from the top', async () => {
    const { reader, calls } = fake(50);
    const app = appWith(search(reader));
    const first = (await json(await app.request('/v1/venues'))).body as { next_cursor: string };
    const near = await app.request(`/v1/venues?near=true&cursor=${first.next_cursor}`);
    const named = await app.request(`/v1/venues?q=cafe&cursor=${first.next_cursor}`);
    expect([near.status, named.status, calls.length]).toEqual([422, 422, 1]);
  });

  test('near: distance in whole kilometres, and the next cursor carries the exact distance', async () => {
    const { reader, calls } = fake(30, (n) =>
      row(n, { distanceM: n * 700 + 0.25, sortKey: String(n * 700 + 0.25) }),
    );
    const app = appWith(search(reader));
    const res = await json(await app.request('/v1/venues?near=true&q=bar'));
    const page = res.body as { items: { distance_km: number | null }[]; next_cursor: string };
    expect(page.items.slice(0, 3).map((item) => item.distance_km)).toEqual([1, 1, 2]);
    await app.request(`/v1/venues?near=true&q=bar&cursor=${page.next_cursor}`);
    expect(calls[1]).toMatchObject({
      filter: { mode: 'near', q: 'bar' },
      after: { key: String(VENUES_PAGE_SIZE * 700 + 0.25), id: id(VENUES_PAGE_SIZE) },
    });
  });

  test('the view: the place and its point, never a member location; distance null outside near', async () => {
    const { reader } = fake(1, (n) => row(n, { busyHoursNote: 'Busy after 6pm' }));
    const app = appWith(search(reader));
    const res = await json(await app.request('/v1/venues?q=Venue'));
    expect(res.body).toEqual({
      items: [
        {
          id: id(1),
          name: 'Venue 001',
          area: 'Lekki',
          category: 'cafe',
          busy_hours_note: 'Busy after 6pm',
          location: { latitude: 6.45, longitude: 3.4 },
          distance_km: null,
        },
      ],
      next_cursor: null,
    });
  });

  test('the query is bounded: an unknown category, an empty q, a limit over 100 are 422 and nothing is read', async () => {
    const { reader, calls } = fake(3);
    const app = appWith(search(reader));
    const statuses = [];
    for (const query of [
      'category=home',
      'q=',
      `q=${'x'.repeat(121)}`,
      'limit=101',
      'limit=0',
      'near=yes',
    ]) {
      statuses.push((await app.request(`/v1/venues?${query}`)).status);
    }
    expect([statuses, calls.length]).toEqual([[422, 422, 422, 422, 422, 422], 0]);
  });

  test('without the service the route answers 503 after its guard', async () => {
    const res = await appWith(undefined).request('/v1/venues');
    expect(res.status).toBe(503);
  });
});

describe('the venue search rules', () => {
  test('the mode: near, then a search, else browse', () => {
    expect([
      venueModeOf({ near: true, q: 'x' }),
      venueModeOf({ q: 'x', category: 'cafe' }),
      venueModeOf({ category: 'cafe' }),
      venueModeOf({ near: false }),
    ]).toEqual(['near', 'search', 'browse', 'browse']);
  });

  test('q matches literally: %, _ and \\ are escaped', () => {
    expect([containsPattern('Café'), containsPattern('50%_off\\')]).toEqual([
      '%Café%',
      '%50\\%\\_off\\\\%',
    ]);
  });

  test('whole kilometres round to the nearest', () => {
    expect([0, 499, 500, 1499, 12_345].map(wholeKilometres)).toEqual([0, 0, 1, 1, 12]);
  });

  test('a distance key takes plain digits, exact when read back', () => {
    const tiny = distanceKey('1.2345e-05');
    expect([distanceKey('1234.5678'), distanceKey('0'), /e/i.test(tiny), Number(tiny)]).toEqual([
      '1234.5678',
      '0',
      false,
      1.2345e-5,
    ]);
    // The codec takes the key back (its numeric form allows at most 100 decimals).
    const codec = venuesCodecs().near;
    const cursor = codec.encode({ key: tiny, id: id(1), toward: 'next' });
    expect(codec.decode(cursor)?.key).toBe(tiny);
  });
});
