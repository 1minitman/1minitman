import { describe, expect, test } from 'bun:test';
import type { MeetupRefusal, MeetupWrite } from '@1minitman/db';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  checkRateLimit,
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { createSmsGate } from '../member-identity';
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
  /** P-1283: the consent record each add and remove hands the store. */
  const consents: unknown[] = [];
  const store: TrustedContactsStore = {
    list: () => Promise.resolve([row(), row({ id: OTHER_ID, status: 'active', optedInAt: at })]),
    read: () => Promise.resolve(row()),
    add: (_m, input, consent) => {
      added.push(input);
      consents.push(consent);
      return Promise.resolve(ok(ID));
    },
    remove: (_m, _id, origin) => {
      consents.push(origin);
      return Promise.resolve(ok(undefined));
    },
    locale: () => Promise.resolve('en'),
    ...over,
  };
  return { store, added, consents };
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
const VERSION = 'privacy-v-test';
const service = (store: TrustedContactsStore, version: string | null = VERSION) =>
  createTrustedContacts({ store, privacyVersion: () => Promise.resolve(version) });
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

  // P-1051 (TRX-827): the opt-in text is paid, so the add goes through the SMS gate first.
  const gated = async (allowed: string[], countryMax = 2, notices?: string[]) => {
    const cap = (key: string, scope: 'country' | 'global', maxRequests: number) => ({
      key,
      scope,
      maxRequests,
      windowSeconds: 86_400,
      lockoutSeconds: null,
      algorithm: 'sliding_window' as const,
      isActive: true,
      failClosed: true,
    });
    const policies = createPolicyStore(
      staticPolicySource([
        cap('sms.country', 'country', countryMax),
        cap('sms.global', 'global', 100),
      ]),
    );
    await policies.reload();
    const smsLimits: RateLimits = { policies, limiter: createMemoryRateLimiter() };
    const { store, added } = fake();
    const smsGate = createSmsGate({
      countryOf: (e164) => Promise.resolve(e164.startsWith('+234') ? 'NG' : 'GH'),
      allowedCountries: () => Promise.resolve(allowed),
      limit: (policy, subject) => checkRateLimit(smsLimits, policy, subject, logger),
      ...(notices
        ? {
            capReached: (cap: { policy: string; subject: string }) => {
              notices.push(`${cap.policy} ${cap.subject}`);
              return Promise.resolve();
            },
          }
        : {}),
    });
    return {
      app: appWith(
        createTrustedContacts({ store, smsGate, privacyVersion: () => Promise.resolve(VERSION) }),
      ),
      added,
    };
  };

  test('P-1051: a number outside sms.allowed_countries is 422 not_allowed, and nothing is added', async () => {
    const { app, added } = await gated(['GH']);
    const res = await post(app, ADD);
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain('not_allowed');
    expect(added).toEqual([]);
  });

  test('P-1051: sms.country counts each add; at the limit it goes on, one over is 429 and nothing is added', async () => {
    const { app, added } = await gated(['NG'], 2);
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await post(app, ADD)).status);
    expect(statuses).toEqual([201, 201, 429]);
    expect(added).toHaveLength(2);
  });

  test('P-1051: reaching sms.country raises one ops notice a window; the member answer is unchanged', async () => {
    const notices: string[] = [];
    const withNotice = await gated(['NG'], 1, notices);
    const without = await gated(['NG'], 1);
    const answers = async (app: Awaited<ReturnType<typeof gated>>['app']) => {
      const out = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await post(app, ADD);
        out.push({ status: res.status, body: (await res.json()) as Record<string, unknown> });
      }
      // The problem's request id differs per request; the rest is compared.
      return out.map(({ status, body }) => ({ status, reason: body.reason ?? body.status }));
    };
    const a = await answers(withNotice.app);
    expect(a).toEqual(await answers(without.app));
    expect(a.map((x) => x.status)).toEqual([201, 429, 429]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(notices).toEqual(['sms.country NG']);
  });

  test('P-1283: an add hands the store the served Privacy Policy version and the request; a remove, the request', async () => {
    const { store, consents } = fake();
    const app = appWith(service(store));
    const res = await app.request('/v1/me/trusted-contacts', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.7',
        'user-agent': 'test-agent',
      },
      body: JSON.stringify(ADD),
    });
    expect(res.status).toBe(201);
    const gone = await app.request(`/v1/me/trusted-contacts/${ID}`, { method: 'DELETE' });
    expect(gone.status).toBe(204);
    expect(consents).toEqual([
      { version: VERSION, ip: '203.0.113.7', userAgent: 'test-agent' },
      { ip: null, userAgent: null },
    ]);
  });

  test('P-1355: an address inet does not take is recorded as none, and the add still succeeds', async () => {
    for (const bad of ['fe80::1%eth0', '999.1.1.1', '1.2.3']) {
      const { store, consents } = fake();
      const app = appWith(service(store));
      const res = await app.request('/v1/me/trusted-contacts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': bad },
        body: JSON.stringify(ADD),
      });
      expect({ bad, status: res.status }).toEqual({ bad, status: 201 });
      expect(consents[0]).toMatchObject({ ip: null });
    }
  });

  test('P-1283: with no Privacy Policy version served, an add is 503 and nothing is added or counted', async () => {
    const { store, added, consents } = fake();
    const res = await post(appWith(service(store, null)), ADD);
    expect(res.status).toBe(503);
    expect([added, consents]).toEqual([[], []]);
  });

  test('rule 28: the number is never in a log line, even on a refusal', () => {
    expect(JSON.stringify(lines)).not.toContain(PHONE.slice(1));
  });
});

describe('trusted_contact.updated (P-1365, GAP-MOD13-11)', () => {
  const ORIGIN = { ip: null, userAgent: null };
  const sentBy = (store: TrustedContactsStore) => {
    const sent: unknown[] = [];
    const contacts = createTrustedContacts({
      store,
      privacyVersion: () => Promise.resolve(VERSION),
      updated: (memberId, contactId, status) => {
        sent.push({ memberId, contactId, status });
        return Promise.resolve();
      },
    });
    return { contacts, sent };
  };

  test('an add sends the new contact’s status to its member, once', async () => {
    const { contacts, sent } = sentBy(fake().store);
    await contacts.add(ME, { name: 'Sister', phone: '+2348000000001', channel: 'sms' }, ORIGIN);
    expect(sent).toEqual([{ memberId: ME, contactId: ID, status: 'waiting_opt_in' }]);
  });

  test('a remove sends `removed` once; repeating it, or a refused remove, sends nothing', async () => {
    let status = 'active';
    const { contacts, sent } = sentBy(
      fake({
        read: () => Promise.resolve(row({ status })),
        remove: () => {
          status = 'removed';
          return Promise.resolve(ok(undefined));
        },
      }).store,
    );
    await contacts.remove(ME, ID, ORIGIN);
    await contacts.remove(ME, ID, ORIGIN);
    expect(sent).toEqual([{ memberId: ME, contactId: ID, status: 'removed' }]);
    const refused = sentBy(fake({ remove: () => Promise.resolve(no('not_found')) }).store);
    await expect(refused.contacts.remove(ME, ID, ORIGIN)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(refused.sent).toEqual([]);
  });
});
