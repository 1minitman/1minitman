import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  mountWebhookRoutes,
  type StoredWebhookEvent,
} from '../../platform/webhooks';
import {
  createTwilioStatusWebhookVendor,
  registerTwilioStatusWebhook,
  TWILIO_FINAL_STATUSES,
  twilioStatusCallbackUrl,
} from './infrastructure/twilio-status-webhook';

// P-1490 (TRX-1265; GAP-MOD18-12): `/webhooks/twilio-status` on the real intake and an in-memory
// store. Twilio signs the form (base64 HMAC-SHA1 of the configured URL then the sorted fields). The
// stored payload is the message id, its status and the error code: never a number (coordinator,
// 2 Jan 2027). Every number here is synthetic.

// Built from parts so no literal looks like a credential.
const TOKEN = ['synthetic', 'signing', 'value'].join('-');
const API = 'https://api.example.test';
const URL_CALLED = `${API}/webhooks/twilio-status`;
const SID = `SM${'0123456789abcdef'.repeat(2)}`;
const TO = '+2348030000601';
const FROM = '+2348000000000';

const routes = (register: (intake: ReturnType<typeof createWebhookIntake>) => void) => {
  const store = createMemoryWebhookStore();
  const enqueued: StoredWebhookEvent[] = [];
  const intake = createWebhookIntake({
    store,
    queue: {
      enqueue: (event) => {
        enqueued.push(event);
        return Promise.resolve();
      },
    },
    logger: createLogger('error'),
  });
  register(intake);
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
  return { app, store, enqueued };
};

const setup = () =>
  routes((intake) =>
    intake.register(createTwilioStatusWebhookVendor({ authToken: TOKEN, publicApiUrl: `${API}/` })),
  );

const callback = (over: Record<string, string> = {}) =>
  new URLSearchParams({
    AccountSid: `AC${'f'.repeat(32)}`,
    ApiVersion: '2010-04-01',
    From: FROM,
    To: TO,
    MessageSid: SID,
    SmsSid: SID,
    SmsStatus: 'delivered',
    MessageStatus: 'delivered',
    ...over,
  });

/** Twilio's documented signing, written out independently of the helper. */
const signByHand = (url: string, fields: URLSearchParams, token = TOKEN) => {
  const names = [...new Set(fields.keys())].sort();
  let data = url;
  for (const name of names) for (const value of fields.getAll(name).sort()) data += name + value;
  return createHmac('sha1', token).update(data).digest('base64');
};

const post = (app: Router, body: URLSearchParams, signature: string | null, host?: string) =>
  app.request('/webhooks/twilio-status', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(host ? { Host: host } : {}),
      ...(signature === null ? {} : { 'X-Twilio-Signature': signature }),
    },
    body: body.toString(),
  });

describe('/webhooks/twilio-status (P-1490)', () => {
  test('a signed final status is stored and handed on, with the message id, status and error code only', async () => {
    const { app, store, enqueued } = setup();
    const body = callback({ MessageStatus: 'undelivered', ErrorCode: '30003' });
    const res = await post(app, body, signByHand(URL_CALLED, body));
    expect(res.status).toBe(200);
    expect(enqueued).toMatchObject([
      { provider: 'twilio', eventType: 'sms.status.undelivered', status: 'received' },
    ]);
    const rows = [...store.rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventId: `${SID}:undelivered`, signatureValid: true });
    expect(rows[0]!.payload).toEqual({ sid: SID, status: 'undelivered', error_code: '30003' });
    // No number is stored anywhere in the row (coordinator rule 2).
    const text = JSON.stringify(rows[0]);
    expect(text).not.toContain(TO);
    expect(text).not.toContain(FROM);
    expect(text).not.toContain('2348');
    // Twilio retries: the same status of the same message is a duplicate.
    expect((await post(app, body, signByHand(URL_CALLED, body))).status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('delivered, read, undelivered and failed are handled; every other status is stored as ignored', async () => {
    const { app, store, enqueued } = setup();
    for (const status of ['queued', 'sent', 'delivered', 'read', 'failed']) {
      const body = callback({ MessageStatus: status });
      expect((await post(app, body, signByHand(URL_CALLED, body))).status).toBe(200);
    }
    expect(enqueued.map((e) => e.eventType)).toEqual([
      'sms.status.delivered',
      'sms.status.read',
      'sms.status.failed',
    ]);
    expect([...store.rows.values()].filter((r) => r.status === 'ignored')).toHaveLength(2);
    expect([...TWILIO_FINAL_STATUSES]).toEqual(['delivered', 'read', 'undelivered', 'failed']);
  });

  test('refused with 401, never handed on and no body kept: no signature, a tampered field, another URL or Host, another token', async () => {
    const { app, store, enqueued } = setup();
    const body = callback();
    const tampered = callback({ MessageStatus: 'failed' });
    const cases = [
      await post(app, body, null),
      await post(app, tampered, signByHand(URL_CALLED, body)),
      await post(app, body, signByHand(`${API}/webhooks/twilio-status?x=1`, body)),
      await post(app, body, signByHand('http://api.example.test/webhooks/twilio-status', body)),
      // Signed for the URL the request's Host header names: the check uses the configured URL.
      await post(
        app,
        body,
        signByHand('https://evil.example.test/webhooks/twilio-status', body),
        'evil.example.test',
      ),
      await post(app, body, signByHand(URL_CALLED, body, ['another', 'value'].join('-'))),
    ];
    expect(cases.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(enqueued).toEqual([]);
    // The intake keeps only what the forgery alert counts (P-1038, L1): never the body.
    for (const row of store.rows.values()) {
      expect(row).toMatchObject({ signatureValid: false, status: 'ignored', payload: {} });
      expect(JSON.stringify(row)).not.toContain('2348');
    }
  });

  test('a body with no message id or an unknown status is 400; a malformed error code is dropped', async () => {
    const { app, store } = setup();
    const bad: Record<string, string>[] = [{ MessageSid: 'nope' }, { MessageStatus: 'exploded' }];
    for (const over of bad) {
      const body = callback(over);
      expect((await post(app, body, signByHand(URL_CALLED, body))).status).toBe(400);
    }
    const odd = callback({ ErrorCode: '30003; DROP' });
    expect((await post(app, odd, signByHand(URL_CALLED, odd))).status).toBe(200);
    expect([...store.rows.values()].at(-1)!.payload).toEqual({
      sid: SID,
      status: 'delivered',
      error_code: null,
    });
  });

  test('the vendor needs its token and a URL; the callback URL is the public one', () => {
    expect(() => createTwilioStatusWebhookVendor({ authToken: '', publicApiUrl: API })).toThrow(
      'TWILIO_AUTH_TOKEN',
    );
    expect(() =>
      createTwilioStatusWebhookVendor({ authToken: TOKEN, publicApiUrl: 'not a url' }),
    ).toThrow('PUBLIC_API_URL');
    expect(twilioStatusCallbackUrl(`${API}//`)).toBe(URL_CALLED);
  });
});

describe('/webhooks/twilio-status unconfigured (fails closed)', () => {
  const routesFor = (env: { TWILIO_AUTH_TOKEN?: string; PUBLIC_API_URL?: string }) => {
    const warnings: unknown[] = [];
    const logger = { ...createLogger('error'), warn: (...args: unknown[]) => warnings.push(args) };
    const built = routes((intake) =>
      registerTwilioStatusWebhook({
        env: { APP_ENV: 'staging', ...env },
        webhooks: intake,
        logger,
      }),
    );
    return { ...built, warnings };
  };

  test('without the token or the public URL the route answers 503 and stores nothing', async () => {
    const envs = [{ PUBLIC_API_URL: API }, { TWILIO_AUTH_TOKEN: TOKEN }, {}];
    const warned: number[] = [];
    for (const env of envs) {
      const { app, store, warnings } = routesFor(env);
      const fields = callback();
      const res = await post(app, fields, signByHand(URL_CALLED, fields));
      expect(res.status).toBe(503);
      expect(((await res.json()) as { reason: string }).reason).toBe('dependency_unavailable');
      expect(store.rows.size).toBe(0);
      warned.push(warnings.length);
    }
    // Named only when Twilio is in use (its token is set) but the public URL is not.
    expect(warned).toEqual([0, 1, 0]);
  });

  test('with both, the signed status is taken', async () => {
    const { app, store } = routesFor({ TWILIO_AUTH_TOKEN: TOKEN, PUBLIC_API_URL: API });
    const fields = callback();
    expect((await post(app, fields, signByHand(URL_CALLED, fields))).status).toBe(200);
    expect(store.rows.size).toBe(1);
  });
});
