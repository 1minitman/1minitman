import { describe, expect, test } from 'bun:test';
import { mintShareToken } from '@1minitman/db';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { createMemoryRateLimiter, type RateLimits } from '../../platform/rate-limit';
import type { RateLimitPolicy } from '../../platform/rate-limit/policies';
import type { ShareStore, ShareViewRow } from './application/share-page';
import { createSharePage, mountShareRoutes, type SharePage } from './index';

// MOD-13-API-06 (P-0577): LG5's route with a fake store. Only the token's hash reaches the store;
// text that is not a token is a 404 without a read; unknown and live-but-hidden are the same 404;
// `Cache-Control: no-store` on every answer; `share.read` per IP; a view is counted; the page is
// exactly the view's row (kind from the alert; the coarse area only when the view gives it).

const row = (over: Partial<ShareViewRow> = {}): ShareViewRow => ({
  meetupTitle: 'Coffee',
  startsAt: '2027-01-02T09:00:00.000000Z',
  endsAt: '2027-01-02T11:00:00.000000Z',
  venueName: 'Synthetic cafe',
  venueArea: 'Lekki',
  venueLatitude: 6.43,
  venueLongitude: 3.42,
  matchNickname: 'Bee',
  matchVerified: true,
  alerted: false,
  memberPhone: null,
  coarseLatitude: null,
  coarseLongitude: null,
  emergencyCountry: 'NG',
  emergencyNumber: '112',
  emergencyNumberVerified: true,
  ...over,
});

const fake = (show: ShareViewRow | null) => {
  const seen: { view: string[]; viewed: string[] } = { view: [], viewed: [] };
  const store: ShareStore = {
    view: (hash) => {
      seen.view.push(hash.toString('hex'));
      return Promise.resolve(show);
    },
    viewed: (hash) => {
      seen.viewed.push(hash.toString('hex'));
      return Promise.resolve(show !== null);
    },
  };
  return { store, seen };
};

const lines: unknown[] = [];
const logger = {
  debug: (...a: unknown[]) => lines.push(a),
  info: (...a: unknown[]) => lines.push(a),
  warn: (...a: unknown[]) => lines.push(a),
  error: (...a: unknown[]) => lines.push(a),
  child: () => logger,
} as unknown as Logger;

const limits = (maxRequests?: number): RateLimits => {
  const policy = maxRequests
    ? ({
        key: 'share.read',
        scope: 'ip',
        maxRequests,
        windowSeconds: 3600,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      } as RateLimitPolicy)
    : undefined;
  return {
    policies: {
      get: (key) => (key === 'share.read' ? policy : undefined),
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (page: SharePage | undefined, rateLimits = limits()) => {
  const app = createRouter().basePath('/public/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountShareRoutes(app, { rateLimits, ...(page ? { page } : {}) });
  return app;
};

describe('LG5: the trusted contact’s page', () => {
  test('rule 18: a live share: 200 with exactly the view’s fields, no-store, the hash looked up and one view counted', async () => {
    const { token, hash } = mintShareToken();
    const { store, seen } = fake(row());
    const res = await appWith(createSharePage({ store })).request(`/public/v1/share/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      kind: 'date_shared',
      meetup: {
        title: 'Coffee',
        starts_at: '2027-01-02T09:00:00.000000Z',
        ends_at: '2027-01-02T11:00:00.000000Z',
      },
      venue: {
        name: 'Synthetic cafe',
        area: 'Lekki',
        location: { latitude: 6.43, longitude: 3.42 },
      },
      // P-1030 (H6): the nickname only; first_name is kept in the contract, always null.
      match: { nickname: 'Bee', first_name: null, verified: true },
      member_phone: null,
      coarse_area: null,
      emergency_country: 'NG',
      emergency_number: '112',
      emergency_number_verified: true,
    });
    expect(seen).toEqual({ view: [hash.toString('hex')], viewed: [hash.toString('hex')] });
  });

  test('rule 18: after a missed check-in: the kind, the member’s number and the coarse area the view gives', async () => {
    const { token } = mintShareToken();
    const { store } = fake(
      row({
        alerted: true,
        memberPhone: '+2348031234567',
        coarseLatitude: 6.43,
        coarseLongitude: 3.42,
      }),
    );
    const body = (await (
      await appWith(createSharePage({ store })).request(`/public/v1/share/${token}`)
    ).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: 'missed_checkin',
      member_phone: '+2348031234567',
      coarse_area: { latitude: 6.43, longitude: 3.42 },
    });
  });

  test('P-1366 (rule 21): no number is null and unverified; a number not confirmed says so; never verified without a number', async () => {
    const read = async (over: Partial<ShareViewRow>) => {
      const { token } = mintShareToken();
      const { store } = fake(row(over));
      const body = (await (
        await appWith(createSharePage({ store })).request(`/public/v1/share/${token}`)
      ).json()) as Record<string, unknown>;
      return {
        emergency_number: body.emergency_number,
        emergency_number_verified: body.emergency_number_verified,
      };
    };
    expect(await read({ emergencyNumber: null, emergencyNumberVerified: false })).toEqual({
      emergency_number: null,
      emergency_number_verified: false,
    });
    expect(await read({ emergencyNumber: '199', emergencyNumberVerified: false })).toEqual({
      emergency_number: '199',
      emergency_number_verified: false,
    });
    expect(await read({ emergencyNumber: null, emergencyNumberVerified: true })).toEqual({
      emergency_number: null,
      emergency_number_verified: false,
    });
  });

  test('rule 19: unknown and malformed tokens are the same 404, with no-store; a malformed one reads nothing', async () => {
    const { store, seen } = fake(null);
    const app = appWith(createSharePage({ store }));
    const unknown = await app.request(`/public/v1/share/${mintShareToken().token}`);
    const malformed = await app.request('/public/v1/share/not-a-token');
    const bodies = [await unknown.json(), await malformed.json()] as {
      reason: string;
      status: number;
    }[];
    expect([unknown.status, malformed.status]).toEqual([404, 404]);
    expect(bodies.map((b) => b.reason)).toEqual(['not_found', 'not_found']);
    expect([unknown.headers.get('cache-control'), malformed.headers.get('cache-control')]).toEqual([
      'no-store',
      'no-store',
    ]);
    expect([seen.view.length, seen.viewed.length]).toEqual([1, 0]);
  });

  test('share.read limits reads per IP (token guessing): over it, 429 with no-store', async () => {
    const { store } = fake(null);
    const app = appWith(createSharePage({ store }), limits(2));
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 3; i += 1) {
      last = await app.request(`/public/v1/share/${mintShareToken().token}`, {
        headers: { 'x-forwarded-for': '203.0.113.7' },
      });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([404, 404, 429]);
    expect(last!.headers.get('cache-control')).toBe('no-store');
  });

  test('rule 28: without the service the page answers 503; the token is never logged', async () => {
    const { token } = mintShareToken();
    const res = await appWith(undefined).request(`/public/v1/share/${token}`);
    expect(res.status).toBe(503);
    expect(JSON.stringify(lines)).not.toContain(token);
  });
});
