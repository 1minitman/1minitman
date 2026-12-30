import { INTERNAL_SOURCES } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  mountWebhookRoutes,
  type WebhookQueue,
} from '../../platform/webhooks';
import { createNotifications } from '../notifications';
import {
  createFlutterwaveWebhookVendor,
  createRevenueCatWebhookVendor,
  FLUTTERWAVE_EVENT_TYPES,
  registerBillingWebhooks,
  REVENUECAT_EVENT_TYPES,
} from './index';

// MOD-10-API-03 (P-0508): `/webhooks/revenuecat` on the shared intake (rule 3; GAP-MOD10-25). The
// secret here is a test value, never a real one; nothing reads vendor settings from the
// environment.

const SECRET = 'Bearer test-only-not-a-real-secret';

const quietLogger = () => {
  const warned: { message: string; fields?: Record<string, unknown> }[] = [];
  const make = (): Logger => ({
    debug: () => undefined,
    info: () => undefined,
    warn: (message, fields) => warned.push({ message, fields }),
    error: () => undefined,
    child: () => make(),
  });
  return { logger: make(), warned };
};

const setup = (secret: string, appEnv = 'staging') => {
  const enqueued: unknown[] = [];
  const queue: WebhookQueue = {
    enqueue: (event) => {
      enqueued.push(event);
      return Promise.resolve();
    },
  };
  const { logger, warned } = quietLogger();
  const store = createMemoryWebhookStore();
  const intake = createWebhookIntake({ store, queue, logger });
  registerBillingWebhooks({
    env: { APP_ENV: appEnv, REVENUECAT_WEBHOOK_AUTH: secret, FLUTTERWAVE_WEBHOOK_HASH: 'set' },
    webhooks: intake,
    logger,
  });
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
  return { app, intake, enqueued, warned, store };
};

const body = (id: string, type = 'INITIAL_PURCHASE') =>
  JSON.stringify({ api_version: '1.0', event: { id, type, app_user_id: 'u-1' } });

const post = (app: Router, payload: string, auth: string | null, path = 'revenuecat') =>
  app.request(`/webhooks/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth === null ? {} : { Authorization: auth }),
    },
    body: payload,
  });

const reasonOf = async (res: Response) => ((await res.json()) as { reason: string }).reason;

describe('RevenueCat webhooks (rule 3)', () => {
  test('GAP-MOD10-25: unset, the route answers 503 and stores nothing; the missing name is logged', async () => {
    const { app, enqueued, warned } = setup('');
    const res = await post(app, body('evt_1'), SECRET);
    expect(res.status).toBe(503);
    expect(await reasonOf(res)).toBe('dependency_unavailable');
    expect(enqueued).toEqual([]);
    expect(warned).toEqual([
      {
        message: 'the RevenueCat webhook is off: its secret is not set',
        fields: { missing: ['REVENUECAT_WEBHOOK_AUTH'] },
      },
    ]);
    // Locally the same, without the warning.
    expect(setup('', 'local').warned).toEqual([]);
  });

  test('the Authorization value is checked before anything is processed', async () => {
    const { app, enqueued } = setup(SECRET);
    expect((await post(app, body('evt_2'), null)).status).toBe(401);
    expect((await post(app, body('evt_2'), `${SECRET}x`)).status).toBe(401);
    expect((await post(app, body('evt_2'), SECRET.toLowerCase())).status).toBe(401);
    expect(enqueued).toEqual([]);
    const ok = await post(app, body('evt_2'), SECRET);
    expect(ok.status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('stored once: a replay is acknowledged and not processed again', async () => {
    const { app, enqueued } = setup(SECRET);
    expect((await post(app, body('evt_3'), SECRET)).status).toBe(200);
    expect((await post(app, body('evt_3'), SECRET)).status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('the TR §12 types are processed; any other is stored as ignored; a body with no event is 400', async () => {
    const { app, enqueued } = setup(SECRET);
    for (const [i, type] of REVENUECAT_EVENT_TYPES.entries()) {
      expect((await post(app, body(`evt_t${i}`, type), SECRET)).status).toBe(200);
    }
    expect(enqueued).toHaveLength(REVENUECAT_EVENT_TYPES.length);
    expect((await post(app, body('evt_test', 'TEST'), SECRET)).status).toBe(200);
    expect(enqueued).toHaveLength(REVENUECAT_EVENT_TYPES.length);
    expect((await post(app, JSON.stringify({ api_version: '1.0' }), SECRET)).status).toBe(400);
    expect(
      (await post(app, JSON.stringify({ event: { id: 7, type: 'RENEWAL' } }), SECRET)).status,
    ).toBe(400);
  });

  test('P-0511: an outside RESTORE is stored as ignored and never processed; a restore: id is refused', async () => {
    const { app, enqueued, store } = setup(SECRET);
    const other = '01936f8e-0000-7000-8000-0000000000aa';
    const outside = JSON.stringify({
      api_version: '1.0',
      event: { id: 'evt_restore', type: 'RESTORE', app_user_id: other },
    });
    expect((await post(app, outside, SECRET)).status).toBe(200);
    expect(enqueued).toEqual([]);
    expect([...store.rows.values()].map((r) => [r.eventId, r.eventType, r.status])).toEqual([
      ['evt_restore', 'RESTORE', 'ignored'],
    ]);
    // A body taking the member API's own id form is refused, so it holds no member's hour.
    const squat = JSON.stringify({
      api_version: '1.0',
      event: { id: `restore:${other}:1`, type: 'RESTORE', app_user_id: other },
    });
    expect((await post(app, squat, SECRET)).status).toBe(400);
    expect(store.rows.size).toBe(1);
    // Nor a refund hand-off's id (P-0519).
    for (const id of [`refund:${other}`, `refund-check:${other}:1`]) {
      const refund = JSON.stringify({
        api_version: '1.0',
        event: { id, type: 'CANCELLATION', app_user_id: other },
      });
      expect((await post(app, refund, SECRET)).status).toBe(400);
    }
    expect(store.rows.size).toBe(1);
  });

  test('P-1036: a signed body naming one of our hand-offs as its source is refused and stores nothing', async () => {
    const { app, enqueued, store } = setup(SECRET);
    for (const source of INTERNAL_SOURCES) {
      const forged = JSON.stringify({
        api_version: '1.0',
        source,
        event: { id: `evt_forged_${source}`, type: 'RENEWAL', app_user_id: 'x' },
      });
      expect((await post(app, forged, SECRET)).status).toBe(400);
    }
    expect(enqueued).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  test('the port: provider, path and availability follow the secret', () => {
    const on = createRevenueCatWebhookVendor({ secret: SECRET });
    const off = createRevenueCatWebhookVendor({ secret: '' });
    expect({ provider: on.provider, path: on.path }).toEqual({
      provider: 'revenuecat',
      path: 'revenuecat',
    });
    expect([on.available?.(), off.available?.()]).toEqual([true, false]);
    const headers = new Headers({ authorization: '' });
    expect(off.verify({ rawBody: new Uint8Array(), headers })).toBe(false);
  });

  test('P-1038 L9: Resend and Termii unset answer the same 503 as RevenueCat unset', async () => {
    const { logger } = quietLogger();
    const intake = createWebhookIntake({
      store: createMemoryWebhookStore(),
      queue: { enqueue: () => Promise.resolve() },
      logger,
    });
    createNotifications({
      env: {
        APP_ENV: 'local',
        RESEND_WEBHOOK_SECRET: '',
        TERMII_SECRET_KEY: '',
        RESEND_API_KEY: '',
        EMAIL_FROM: '',
        TERMII_API_KEY: '',
        TERMII_SENDER_ID: '',
        TERMII_BASE_URL: '',
        TWILIO_ACCOUNT_SID: '',
        TWILIO_AUTH_TOKEN: '',
        TWILIO_MESSAGING_SERVICE_SID: '',
        TWILIO_FROM_NUMBER: '',
      },
      webhooks: intake,
      logger,
    });
    expect(intake.vendorFor('resend')?.available?.()).toBe(false);
    expect(intake.vendorFor('termii')?.available?.()).toBe(false);
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
    expect((await post(app, body('evt_r'), SECRET, 'resend')).status).toBe(503);
    expect((await post(app, body('evt_t'), SECRET, 'termii')).status).toBe(503);
  });
});

describe('Flutterwave webhooks (P-0512)', () => {
  const HASH = 'test-only-not-a-real-hash';
  const appWith = (secret: string) => {
    const enqueued: unknown[] = [];
    const { logger } = quietLogger();
    const intake = createWebhookIntake({
      store: createMemoryWebhookStore(),
      queue: {
        enqueue: (event) => {
          enqueued.push(event);
          return Promise.resolve();
        },
      },
      logger,
    });
    intake.register(createFlutterwaveWebhookVendor({ secret }));
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
    return { app, enqueued };
  };
  const charge = (id: number, event = 'charge.completed') =>
    JSON.stringify({ event, data: { id, tx_ref: 'fw.abc', status: 'successful' } });
  const send = (app: Router, body: string, hash: string | null) =>
    app.request('/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(hash ? { 'verif-hash': hash } : {}) },
      body,
    });

  test('unset: 503 and nothing stored; the secret hash is checked before anything else', async () => {
    const off = appWith('');
    expect((await send(off.app, charge(1), HASH)).status).toBe(503);
    expect(off.enqueued).toEqual([]);
    const { app, enqueued } = appWith(HASH);
    expect((await send(app, charge(1), null)).status).toBe(401);
    expect((await send(app, charge(1), `${HASH}x`)).status).toBe(401);
    expect(enqueued).toEqual([]);
    expect((await send(app, charge(1), HASH)).status).toBe(200);
    expect((await send(app, charge(1), HASH)).status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('GAP-MOD10-25: an unset hash is logged by name outside local, never its value', () => {
    const warnedFor = (hash: string, appEnv: string) => {
      const { logger, warned } = quietLogger();
      const intake = createWebhookIntake({
        store: createMemoryWebhookStore(),
        queue: { enqueue: () => Promise.resolve() },
        logger,
      });
      registerBillingWebhooks({
        env: { APP_ENV: appEnv, REVENUECAT_WEBHOOK_AUTH: SECRET, FLUTTERWAVE_WEBHOOK_HASH: hash },
        webhooks: intake,
        logger,
      });
      return warned;
    };
    expect(warnedFor('', 'staging')).toEqual([
      {
        message: 'the Flutterwave webhook is off: its secret is not set',
        fields: { missing: ['FLUTTERWAVE_WEBHOOK_HASH'] },
      },
    ]);
    expect(warnedFor('', 'local')).toEqual([]);
    expect(warnedFor(HASH, 'staging')).toEqual([]);
  });

  test('a body taking a hand-off id form is refused, so it holds no reference or subscription', async () => {
    const { app, enqueued } = appWith(HASH);
    // P-0512's verify hand-off, P-0516's cancel, downgrade and stop, and P-0935's member undo.
    for (const event of [
      'verify',
      'cancel',
      'downgrade',
      'stop',
      'refund',
      'refund-check',
      'uncancel',
      'renewal-poll',
      'renewal-missed',
    ]) {
      const squat = JSON.stringify({ event, data: { id: 'fw.abc', tx_ref: 'fw.abc' } });
      expect((await send(app, squat, HASH)).status).toBe(400);
    }
    expect(enqueued).toEqual([]);
  });

  test('P-1036: a signed body naming one of our hand-offs as its source is refused', async () => {
    const { app, enqueued } = appWith(HASH);
    for (const source of INTERNAL_SOURCES) {
      const forged = JSON.stringify({
        event: 'charge.completed',
        source,
        data: { id: 4242, tx_ref: 'fw.abc', provider_subscription_id: '77', member_id: 'x' },
      });
      expect((await send(app, forged, HASH)).status).toBe(400);
    }
    expect(enqueued).toEqual([]);
  });

  test('charge.completed is processed; other events are stored as ignored; unreadable is 400', async () => {
    expect(FLUTTERWAVE_EVENT_TYPES).toEqual(['charge.completed']);
    const { app, enqueued } = appWith(HASH);
    expect((await send(app, charge(2, 'subscription.cancelled'), HASH)).status).toBe(200);
    expect(enqueued).toEqual([]);
    expect(
      (await send(app, JSON.stringify({ event: 'charge.completed', data: {} }), HASH)).status,
    ).toBe(400);
    // P-1292 (TRX-1066): a charge with no reference (a recurring one may have none) is stored and
    // processed; billing.sync verifies it by its id.
    expect(
      (await send(app, JSON.stringify({ event: 'charge.completed', data: { id: 3 } }), HASH))
        .status,
    ).toBe(200);
    expect(enqueued).toHaveLength(1);
    const port = createFlutterwaveWebhookVendor({ secret: HASH });
    expect({ provider: port.provider, path: port.path, on: port.available?.() }).toEqual({
      provider: 'flutterwave',
      path: 'flutterwave',
      on: true,
    });
  });
});
