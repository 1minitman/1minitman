import { describe, expect, test } from 'bun:test';
import type { MeetupRefusal, MeetupWrite } from '@1minitman/db';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import { createMemoryRateLimiter, type RateLimits } from '../../platform/rate-limit';
import type { RateLimitPolicy } from '../../platform/rate-limit/policies';
import type { TrustedContactRow, TrustedContactsStore } from './application/trusted-contacts';
import { createTrustedContacts, mountTrustedContactsRoutes, type TrustedContacts } from './index';

// MOD-13-API-05 (P-0568): LG4's routes with a fake store. The add queues nothing here (the
// definer does), each refusal is its problem (rule 13: 409 over the cap or for a duplicate; 422
// for the member's own number), `trusted_contacts.add` limits adds only, a remove is 204 and safe
// to repeat, and the number never appears in a log line. The SQL is change-set-0165.test.ts's.

const ME = '0190a5a0-0000-7000-8000-0000000000aa';
const ID = '0190a5a0-0000-7000-8000-000000000001';
// A second contact's id: a UUID, as the list's schema requires (GAP-MOD13-22).
const OTHER_ID = '0190a5a0-0000-7000-8000-000000000005';
const at = '2027-01-02T09:00:00.000000Z';
const PHONE = '+2348031234567';

const row = (over: Partial<TrustedContactRow> = {}): TrustedContactRow => ({
  id: ID,
  name: 'Sister',
  phone: PHONE,
  channel: 'whatsapp',
  relationship: 'sister',
  status: 'waiting_opt_in',
  optedInAt: null,
  createdAt: at,
  ...over,
});
const ok = <T>(value: T): MeetupWrite<T> => ({ ok: true, value });
const no = (refusal: MeetupRefusal): MeetupWrite<never> => ({ ok: false, refusal });

const fake = (over: Partial<TrustedContactsStore> = {}) => {
  const added: unknown[] = [];
  const store: TrustedContactsStore = {
    list: () => Promise.resolve([row(), row({ id: OTHER_ID, status: 'active', optedInAt: at })]),
    read: () => Promise.resolve(row()),
    add: (_m, input) => {
      added.push(input);
      return Promise.resolve(ok(ID));
    },
    remove: () => Promise.resolve(ok(undefined)),
    ...over,
  };
  return { store, added };
};

const guards: MemberGuards = {
  requireMember: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
      await next();
    }),
  requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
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
        key: 'trusted_contacts.add',
        scope: 'account',
        maxRequests,
        windowSeconds: 86_400,
        lockoutSeconds: null,
        algorithm: 'fixed_window',
        isActive: true,
      } as RateLimitPolicy)
    : undefined;
  return {
    policies: {
      get: (key) => (key === 'trusted_contacts.add' ? policy : undefined),
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  };
};

const appWith = (contacts: TrustedContacts | undefined, rateLimits = limits()) => {
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  mountTrustedContactsRoutes(app, { guards, rateLimits, ...(contacts ? { contacts } : {}) });
  return app;
};
const service = (store: TrustedContactsStore) => createTrustedContacts({ store });
const post = (app: ReturnType<typeof appWith>, body: unknown) =>
  app.request('/v1/me/trusted-contacts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const ADD = { name: 'Sister', phone: PHONE, relationship: 'sister' };

describe('LG4: trusted contacts', () => {
  test('the list is the member’s live contacts with their status', async () => {
    const res = await appWith(service(fake().store)).request('/v1/me/trusted-contacts');
    const body = (await res.json()) as { items: { status: string; phone: string }[] };
    expect([res.status, body.items.map((i) => i.status), body.items[0]!.phone]).toEqual([
      200,
      ['waiting_opt_in', 'active'],
      PHONE,
    ]);
  });

  test('add: 201, waiting for YES, WhatsApp unless said; the definer gets exactly the fields', async () => {
    const { store, added } = fake();
    const res = await post(appWith(service(store)), ADD);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: ID, status: 'waiting_opt_in', opted_in_at: null });
    expect(added).toEqual([
      { name: 'Sister', phone: PHONE, channel: 'whatsapp', relationship: 'sister' },
    ]);
  });

  test('rule 13 and the bounds: over the cap or a duplicate is 409; the member’s own number or a bad number is 422', async () => {
    const statuses: number[] = [];
    for (const refusal of ['contact_limit', 'duplicate_contact', 'own_number'] as const) {
      statuses.push(
        (await post(appWith(service(fake({ add: () => Promise.resolve(no(refusal)) }).store)), ADD))
          .status,
      );
    }
    const app = appWith(service(fake().store));
    statuses.push((await post(app, { ...ADD, phone: '08031234567' })).status);
    statuses.push((await post(app, { ...ADD, name: '' })).status);
    expect(statuses).toEqual([409, 409, 422, 422, 422]);
  });

  test('trusted_contacts.add limits adds (each queues a text to someone else); the list and removes are not limited', async () => {
    const app = appWith(service(fake().store), limits(1));
    const first = await post(app, ADD);
    const second = await post(app, ADD);
    const list = await app.request('/v1/me/trusted-contacts');
    const remove = await app.request(`/v1/me/trusted-contacts/${ID}`, { method: 'DELETE' });
    expect([first.status, second.status, list.status, remove.status]).toEqual([201, 429, 200, 204]);
  });

  test('remove: 204 and safe to repeat; another member’s contact is 404', async () => {
    const app = appWith(service(fake().store));
    const again = await app.request(`/v1/me/trusted-contacts/${ID}`, { method: 'DELETE' });
    const other = appWith(service(fake({ remove: () => Promise.resolve(no('not_found')) }).store));
    const missing = await other.request(`/v1/me/trusted-contacts/${ID}`, { method: 'DELETE' });
    expect([again.status, missing.status]).toEqual([204, 404]);
  });

  test('a contact read back as missing after the add is a 404; without the service every route is 503', async () => {
    const gone = appWith(service(fake({ read: () => Promise.resolve(null) }).store));
    expect((await post(gone, ADD)).status).toBe(404);
    const none = appWith(undefined);
    const statuses = [
      (await none.request('/v1/me/trusted-contacts')).status,
      (await post(none, ADD)).status,
      (await none.request(`/v1/me/trusted-contacts/${ID}`, { method: 'DELETE' })).status,
    ];
    expect(statuses).toEqual([503, 503, 503]);
  });

  test('rule 28: the number is never in a log line, even on a refusal', () => {
    expect(JSON.stringify(lines)).not.toContain(PHONE.slice(1));
  });
});
