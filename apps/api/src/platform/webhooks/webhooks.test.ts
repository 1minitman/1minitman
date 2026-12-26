import { describe, expect, test } from 'bun:test';
import { requestContext } from '../http/middleware';
import { errorHandler, notFoundHandler } from '../http/problem';
import { createRouter, type Router } from '../http/router';
import { createLogger, type Logger } from '../logger';
import type { SurfaceDeps } from '../../surfaces';
import { createWebhooksRouter } from '../../surfaces';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimitPolicy,
  type RateLimits,
} from '../rate-limit';
import { createFakeVendor, FAKE_SIGNATURE_HEADER, signFake } from './fake-vendor';
import { createWebhookIntake, type WebhookIntake, type WebhookQueue } from './intake';
import { mountWebhookRoutes, WEBHOOKS_INBOUND_POLICY } from './routes';
import { createMemoryWebhookStore, type StoredWebhookEvent, type WebhookStore } from './store';
import { constantTimeEqual, unconfiguredVendor, type WebhookVendor } from './vendor';

// MOD-00 plan §4.3 rule 11 and the response table of 1MM-STD-13 §4.7, against a fake vendor and
// an in-memory store. The PostgreSQL store is covered in webhooks.integration.test.ts.

const SECRET = 'test-secret-not-real';

const recordingLogger = () => {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const make = (): Logger => ({
    debug: (message, fields) => lines.push({ level: 'debug', message, fields }),
    info: (message, fields) => lines.push({ level: 'info', message, fields }),
    warn: (message, fields) => lines.push({ level: 'warn', message, fields }),
    error: (message, fields) => lines.push({ level: 'error', message, fields }),
    child: () => make(),
  });
  return { logger: make(), lines };
};

const setup = (
  options: { store?: WebhookStore; queue?: WebhookQueue; vendor?: WebhookVendor } = {},
) => {
  const store = createMemoryWebhookStore();
  const enqueued: StoredWebhookEvent[] = [];
  const queue: WebhookQueue = options.queue ?? {
    enqueue: (event) => {
      enqueued.push(event);
      return Promise.resolve();
    },
  };
  const { logger, lines } = recordingLogger();
  const intake = createWebhookIntake({ store: options.store ?? store, queue, logger });
  intake.register(options.vendor ?? createFakeVendor({ secret: SECRET, path: 'fake' }));
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
  return { app, store, enqueued, intake, lines };
};

const event = (id: string, type = 'thing.happened', data: unknown = { n: 1 }) =>
  JSON.stringify({ id, type, data });

const post = (
  app: Router,
  body: string,
  signature: string | null = signFake(SECRET, body),
  path = 'fake',
) =>
  app.request(`/webhooks/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(signature === null ? {} : { [FAKE_SIGNATURE_HEADER]: signature }),
    },
    body,
  });

const reasonOf = async (res: Response) => ((await res.json()) as { reason: string }).reason;

describe('webhook intake: rule 11 and 1MM-STD-13 §4.7', () => {
  test('a correctly signed event is stored once, acknowledged with 200 and enqueued', async () => {
    const { app, store, enqueued } = setup();
    const res = await post(app, event('evt_1'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    const row = [...store.rows.values()][0];
    expect(row).toMatchObject({
      provider: 'carrier',
      eventId: 'evt_1',
      eventType: 'thing.happened',
      signatureValid: true,
      status: 'received',
    });
    expect(enqueued.map((e) => e.id)).toEqual([row?.id ?? '']);
  });

  test('an invalid signature is stored with signature_valid = false, 401, never processed', async () => {
    const { app, store, enqueued, lines } = setup();
    const body = event('evt_forged');
    const res = await post(app, body, signFake('wrong-secret', body));
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await reasonOf(res)).toBe('webhook_signature_invalid');
    expect([...store.rows.values()]).toEqual([
      expect.objectContaining({ eventId: 'evt_forged', signatureValid: false, status: 'ignored' }),
    ]);
    expect(enqueued).toHaveLength(0);
    const warn = lines.find((l) => l.message === 'webhook signature invalid');
    expect(warn?.fields).toEqual({ provider: 'carrier', stored: true });
  });

  test('a missing signature is the same as an invalid one', async () => {
    const { app, store, enqueued } = setup();
    const res = await post(app, event('evt_unsigned'), null);
    expect(res.status).toBe(401);
    expect([...store.rows.values()][0]?.signatureValid).toBe(false);
    expect(enqueued).toHaveLength(0);
  });

  test('an invalid signature on a body that names no event is refused and not stored', async () => {
    const { app, store } = setup();
    const res = await post(app, 'not json', 'deadbeef');
    expect(res.status).toBe(401);
    expect(store.rows.size).toBe(0);
  });

  test('a signature check that throws fails closed', async () => {
    const vendor = {
      ...createFakeVendor({ secret: SECRET, path: 'fake' }),
      verify: () => {
        throw new TypeError('no signature matches header t=1,v1=abc for body {"phone":"x"}');
      },
    };
    const { app, enqueued, lines } = setup({ vendor });
    const res = await post(app, event('evt_throw'));
    expect(res.status).toBe(401);
    expect(enqueued).toHaveLength(0);
    // Logged with a payload-free label: a vendor library's message can quote the header or body.
    const logged = lines.find((l) => l.message === 'webhook signature check threw');
    expect(logged?.fields).toEqual({ provider: 'carrier', error: 'TypeError' });
    expect(JSON.stringify(lines)).not.toContain('phone');
  });

  test('a duplicate (provider, event_id) is acknowledged with the same 200 and ignored', async () => {
    const { app, store, enqueued } = setup();
    const body = event('evt_dup');
    const first = await post(app, body);
    const again = await Promise.all([
      post(app, body),
      post(app, event('evt_dup', 'thing.happened', 2)),
    ]);
    expect([first.status, ...again.map((r) => r.status)]).toEqual([200, 200, 200]);
    for (const res of again) expect(await res.json()).toEqual({ received: true });
    expect(store.rows.size).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test('a forged copy cannot make the genuine event a duplicate', async () => {
    const { app, store, enqueued } = setup();
    const forged = event('evt_race', 'thing.happened', { forged: true });
    expect((await post(app, forged, 'bad')).status).toBe(401);
    const genuine = event('evt_race', 'thing.happened', { genuine: true });
    expect((await post(app, genuine)).status).toBe(200);
    const row = [...store.rows.values()][0];
    expect(row).toMatchObject({ signatureValid: true, status: 'received' });
    expect(row?.payload).toEqual({
      id: 'evt_race',
      type: 'thing.happened',
      data: { genuine: true },
    });
    expect(enqueued).toHaveLength(1);
    // A later forged copy changes nothing.
    expect((await post(app, forged, 'bad')).status).toBe(401);
    expect([...store.rows.values()][0]?.signatureValid).toBe(true);
    expect(enqueued).toHaveLength(1);
  });

  test('an event type the owning module does not use is stored as ignored, 200, not enqueued', async () => {
    const { app, store, enqueued } = setup();
    const res = await post(app, event('evt_other', 'thing.unused'));
    expect(res.status).toBe(200);
    expect([...store.rows.values()][0]?.status).toBe('ignored');
    expect(enqueued).toHaveLength(0);
  });

  test('a correctly signed body that is not an event is 400 bad_request and not stored', async () => {
    const { app, store } = setup();
    for (const body of [
      'not json',
      JSON.stringify({ id: 'x' }),
      JSON.stringify({ id: '', type: 't' }),
    ]) {
      const res = await post(app, body);
      expect(res.status).toBe(400);
      expect(await reasonOf(res)).toBe('bad_request');
    }
    expect(store.rows.size).toBe(0);
  });

  test('an unknown vendor path is 404 not_found', async () => {
    const { app } = setup();
    const res = await post(app, event('evt_x'), null, 'nobody');
    expect(res.status).toBe(404);
    expect(await reasonOf(res)).toBe('not_found');
  });

  test('GAP-MOD10-25: a vendor that is not available answers 503 and stores nothing', async () => {
    let on = false;
    const vendor = {
      ...createFakeVendor({ secret: SECRET, path: 'fake' }),
      available: () => on,
    };
    const { app, enqueued } = setup({ vendor });
    const res = await post(app, event('evt_off'));
    expect(res.status).toBe(503);
    expect(await reasonOf(res)).toBe('dependency_unavailable');
    expect(enqueued).toHaveLength(0);
    // Not stored: once available, the same event is new, not a duplicate.
    on = true;
    expect((await post(app, event('evt_off'))).status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('when the event cannot be stored the vendor gets 503 so it retries', async () => {
    const failure = Object.assign(new Error('Failed query: insert ... params: {"phone":"x"}'), {
      cause: { code: 'ECONNREFUSED' },
    });
    const store: WebhookStore = { record: () => Promise.reject(failure) };
    const { app, enqueued, lines } = setup({ store });
    const res = await post(app, event('evt_down'));
    expect(res.status).toBe(503);
    expect(await reasonOf(res)).toBe('dependency_unavailable');
    expect(enqueued).toHaveLength(0);
    // The log names the driver code, never the message, which carries the payload.
    const logged = lines.find((l) => l.message === 'webhook could not be stored');
    expect(logged?.fields).toEqual({ provider: 'carrier', error: 'ECONNREFUSED' });
    expect(JSON.stringify(lines)).not.toContain('phone');
    // An invalid signature stays 401 even when it cannot be stored.
    expect((await post(app, event('evt_down2'), 'bad')).status).toBe(401);
  });

  test('an enqueue failure still acknowledges: the row stays pending for webhooks.retry', async () => {
    const failure = Object.assign(new Error('insert job failed: {"phone":"x"}'), { code: '57P01' });
    const queue: WebhookQueue = { enqueue: () => Promise.reject(failure) };
    const { app, store, lines } = setup({ queue });
    const res = await post(app, event('evt_q'));
    expect(res.status).toBe(200);
    const row = [...store.rows.values()][0];
    expect(row?.status).toBe('received');
    const logged = lines.find((l) => l.message.startsWith('webhook enqueue failed'));
    expect(logged?.fields).toEqual({
      provider: 'carrier',
      webhook_event_id: row?.id,
      error: '57P01',
    });
    expect(JSON.stringify(lines)).not.toContain('phone');
  });

  test('the same event id from two providers is two events', async () => {
    const store = createMemoryWebhookStore();
    const { app, intake } = setup({ store });
    intake.register(createFakeVendor({ secret: SECRET, path: 'fake-two', provider: 'daily' }));
    const body = event('evt_shared');
    expect((await post(app, body)).status).toBe(200);
    expect((await post(app, body, signFake(SECRET, body), 'fake-two')).status).toBe(200);
    expect(store.rows.size).toBe(2);
  });
});

describe('P-1038 (TRX-814): inbound webhook hardening', () => {
  test('L1: an invalid signature keeps the row but stores the payload as {}, never the unverified body', async () => {
    const { app, store } = setup();
    const body = event('evt_forged_body', 'thing.happened', { phone: '+2348030000601' });
    expect((await post(app, body, signFake('wrong-secret', body))).status).toBe(401);
    const rows = [...store.rows.values()];
    expect(rows).toEqual([
      {
        id: expect.any(String) as unknown as string,
        provider: 'carrier',
        eventId: 'evt_forged_body',
        eventType: 'thing.happened',
        signatureValid: false,
        payload: {},
        status: 'ignored',
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('2348030000601');
  });

  /** The webhook routes with a `webhooks.inbound` policy of `max` a minute per address. */
  const limited = (max: number) => {
    const policy: RateLimitPolicy = {
      key: WEBHOOKS_INBOUND_POLICY,
      scope: 'ip',
      maxRequests: max,
      windowSeconds: 60,
      lockoutSeconds: null,
      algorithm: 'sliding_window',
      isActive: true,
    };
    const rateLimits: RateLimits = {
      policies: createPolicyStore(staticPolicySource([policy])),
      limiter: createMemoryRateLimiter(),
    };
    return rateLimits;
  };
  const appWith = async (intake: WebhookIntake, rateLimits: RateLimits, viaSurfaces = false) => {
    await rateLimits.policies.reload();
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    app.route(
      '/',
      viaSurfaces
        ? createWebhooksRouter({ webhooks: intake, rateLimits } as unknown as SurfaceDeps)
        : mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake, rateLimits),
    );
    return app;
  };
  const from = (app: Router, ip: string, body: string, path = 'fake') =>
    app.request(`/webhooks/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
        [FAKE_SIGNATURE_HEADER]: signFake(SECRET, body),
      },
      body,
    });

  test('L1: webhooks.inbound counts every POST /webhooks/* per address; over it, 429 rate_limited', async () => {
    const { intake } = setup();
    const app = await appWith(intake, limited(2));
    const statuses = [];
    statuses.push((await from(app, '192.0.2.10', event('evt_rl_1'))).status);
    // An unknown path counts too: the limit is before the vendor is looked up.
    statuses.push((await from(app, '192.0.2.10', event('evt_rl_2'), 'nobody')).status);
    const over = await from(app, '192.0.2.10', event('evt_rl_3'));
    expect([...statuses, over.status]).toEqual([200, 404, 429]);
    expect(await reasonOf(over)).toBe('rate_limited');
    // Another address has its own count.
    expect((await from(app, '192.0.2.11', event('evt_rl_4'))).status).toBe(200);
  });

  test('L1: the app mounts the webhook routes with the policy (createWebhooksRouter)', async () => {
    const { intake } = setup();
    const app = await appWith(intake, limited(1), true);
    expect((await from(app, '192.0.2.20', event('evt_app_1'))).status).toBe(200);
    expect((await from(app, '192.0.2.20', event('evt_app_2'))).status).toBe(429);
  });

  test('L9: an unconfigured vendor answers 503 dependency_unavailable, stores nothing, names no vendor', async () => {
    const store = createMemoryWebhookStore();
    const intake = createWebhookIntake({
      store,
      queue: { enqueue: () => Promise.resolve() },
      logger: createLogger('error'),
    });
    intake.register(unconfiguredVendor('resend', 'resend'));
    // A vendor whose own port says it is not available (RevenueCat, Flutterwave without a secret).
    intake.register({
      ...createFakeVendor({ secret: SECRET, path: 'other' }),
      available: () => false,
    });
    const app = await appWith(intake, limited(100));
    const answer = async (path: string) => {
      const res = await from(app, '192.0.2.30', event('evt_off'), path);
      const { request_id: _id, ...body } = (await res.json()) as Record<string, unknown>;
      return { status: res.status, body };
    };
    const unconfigured = await answer('resend');
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.body.reason).toBe('dependency_unavailable');
    // The same answer whichever vendor; nothing but the route template names a path.
    expect(unconfigured).toEqual(await answer('other'));
    expect(JSON.stringify(unconfigured.body).toLowerCase()).not.toContain('resend');
    expect(store.rows.size).toBe(0);
  });
});

describe('unconfiguredVendor()', () => {
  test('P-1038 L9: never available, verifies nothing, reads nothing, handles nothing', () => {
    const vendor = unconfiguredVendor('termii', 'termii');
    const request = { rawBody: new TextEncoder().encode(event('evt_x')), headers: new Headers() };
    expect([vendor.provider, vendor.path, vendor.available?.()]).toEqual([
      'termii',
      'termii',
      false,
    ]);
    expect(vendor.verify(request)).toBe(false);
    expect(vendor.parse(request)).toBeNull();
    expect(vendor.handles('sms.delivered')).toBe(false);
  });
});

describe('webhook vendor registration', () => {
  const { intake } = setup();
  test('a path is lower-case letters, digits and dashes, and registered once', () => {
    expect(() => intake.register(createFakeVendor({ secret: SECRET, path: 'Bad/Path' }))).toThrow();
    expect(() => intake.register(createFakeVendor({ secret: SECRET, path: '' }))).toThrow();
    expect(() => intake.register(createFakeVendor({ secret: SECRET, path: 'fake' }))).toThrow(
      /already registered/,
    );
  });

  test('the provider must be one webhook_events accepts', () => {
    const vendor = {
      ...createFakeVendor({ secret: SECRET, path: 'other' }),
      provider: 'acme',
    } as unknown as WebhookVendor;
    expect(() => intake.register(vendor)).toThrow(/webhook_events.provider/);
  });
});

describe('constantTimeEqual()', () => {
  test('equal only for the same bytes, whatever the input form', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', new TextEncoder().encode('abc'))).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
  });
});
