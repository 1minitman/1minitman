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
  classifyReply,
  createTwilioSmsWebhookVendor,
  registerTwilioSmsWebhook,
  STOP_REPLIES,
  twilioSignature,
  YES_REPLIES,
} from './infrastructure/twilio-sms-webhook';

// MOD-13-API-07 (P-0586; rule 15; TRX-371): `/webhooks/twilio-sms` on the real intake and an
// in-memory store. The signature is Twilio's (base64 HMAC-SHA1 of the URL then the sorted fields);
// the stored payload is the sender and the reply's class, never the text.

const TOKEN = 'twilio-test-token-not-real';
const API = 'https://api.example.test';
const URL_CALLED = `${API}/webhooks/twilio-sms`;
const SID = `SM${'0123456789abcdef'.repeat(2)}`;

const setup = () => {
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
  intake.register(createTwilioSmsWebhookVendor({ authToken: TOKEN, publicApiUrl: `${API}/` }));
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
  return { app, store, enqueued };
};

const form = (fields: Record<string, string>) => new URLSearchParams(fields);
const inbound = (over: Record<string, string> = {}) =>
  form({
    ToCountry: 'NG',
    Body: 'YES',
    From: '+2348030000601',
    To: '+2348000000000',
    MessageSid: SID,
    AccountSid: `AC${'f'.repeat(32)}`,
    NumMedia: '0',
    ...over,
  });

/** Twilio's documented signing, written out independently of the vendor's helper. */
const signByHand = (url: string, fields: URLSearchParams, token = TOKEN) => {
  const names = [...new Set(fields.keys())].sort();
  let data = url;
  for (const name of names) for (const value of fields.getAll(name).sort()) data += name + value;
  return createHmac('sha1', token).update(data).digest('base64');
};

const post = (app: Router, body: URLSearchParams, signature: string | null) =>
  app.request('/webhooks/twilio-sms', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(signature === null ? {} : { 'X-Twilio-Signature': signature }),
    },
    body: body.toString(),
  });

describe('/webhooks/twilio-sms: a trusted contact reply', () => {
  test("the signature is Twilio's: the URL, then the fields sorted by name, as name + value", () => {
    const fields = inbound();
    expect(twilioSignature(TOKEN, URL_CALLED, fields)).toBe(signByHand(URL_CALLED, fields));
    // Field order on the wire does not matter.
    const reversed = new URLSearchParams([...fields.entries()].reverse());
    expect(twilioSignature(TOKEN, URL_CALLED, reversed)).toBe(signByHand(URL_CALLED, fields));
  });

  test('a signed reply is stored once with the sender and the class only, and handed on', async () => {
    const { app, store, enqueued } = setup();
    const body = inbound({ Body: '  yes ' });
    const res = await post(app, body, signByHand(URL_CALLED, body));
    expect(res.status).toBe(200);
    expect(enqueued).toMatchObject([
      { provider: 'twilio', eventType: 'sms.inbound', status: 'received' },
    ]);
    const rows = [...store.rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventId: SID, signatureValid: true });
    // The text is never stored: only the sender and the class.
    expect(rows[0]!.payload).toEqual({ from: '+2348030000601', reply: 'yes' });
    // Twilio retries: the same message is a duplicate, acknowledged and not handed on again.
    expect((await post(app, body, signByHand(URL_CALLED, body))).status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });

  test('refused with 401 and never handed on: no signature, a tampered field, a signature for another URL, another token', async () => {
    const { app, enqueued } = setup();
    const body = inbound();
    const tampered = inbound({ Body: 'STOP' });
    const cases = [
      await post(app, body, null),
      await post(app, tampered, signByHand(URL_CALLED, body)),
      await post(app, body, signByHand(`${API}/webhooks/twilio-sms?x=1`, body)),
      await post(app, body, signByHand('http://api.example.test/webhooks/twilio-sms', body)),
      await post(app, body, signByHand(URL_CALLED, body, 'another-token')),
    ];
    expect(cases.map((r) => r.status)).toEqual([401, 401, 401, 401, 401]);
    expect(enqueued).toEqual([]);
  });

  test('a sender that is no phone number is stored as ignored, without the sender; a body with no message id is 400', async () => {
    const { app, store, enqueued } = setup();
    const shortCode = inbound({ From: 'MTN' });
    expect((await post(app, shortCode, signByHand(URL_CALLED, shortCode))).status).toBe(200);
    expect(enqueued).toEqual([]);
    expect([...store.rows.values()]).toMatchObject([
      { eventType: 'sms.inbound_other', status: 'ignored', payload: { reply: 'yes' } },
    ]);
    const noSid = inbound({ MessageSid: 'nope' });
    expect((await post(app, noSid, signByHand(URL_CALLED, noSid))).status).toBe(400);
  });

  test('the reply classes: the whole message, trimmed, in any case', () => {
    expect(YES_REPLIES).toEqual(['YES', 'Y']);
    expect(STOP_REPLIES).toEqual(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
    for (const word of ['yes', ' Y ', 'Yes']) expect(classifyReply(word)).toBe('yes');
    for (const word of ['stop', 'StopAll', ' unsubscribe', 'cancel', 'END', 'quit\n'])
      expect(classifyReply(word)).toBe('stop');
    for (const word of ['yes please', 'stop it', 'yes.', '', 'no', 'STOPP'])
      expect(classifyReply(word)).toBe('other');
  });

  test('the vendor needs its token and a URL', () => {
    expect(() => createTwilioSmsWebhookVendor({ authToken: '', publicApiUrl: API })).toThrow(
      'TWILIO_AUTH_TOKEN',
    );
    expect(() =>
      createTwilioSmsWebhookVendor({ authToken: TOKEN, publicApiUrl: 'not a url' }),
    ).toThrow('PUBLIC_API_URL');
  });
});

describe('P-1038 (TRX-814, L9): /webhooks/twilio-sms unconfigured', () => {
  const routesFor = (env: { TWILIO_AUTH_TOKEN?: string; PUBLIC_API_URL?: string }) => {
    const store = createMemoryWebhookStore();
    const intake = createWebhookIntake({
      store,
      queue: { enqueue: () => Promise.resolve() },
      logger: createLogger('error'),
    });
    const warnings: unknown[] = [];
    const logger = { ...createLogger('error'), warn: (...args: unknown[]) => warnings.push(args) };
    registerTwilioSmsWebhook({ env: { APP_ENV: 'staging', ...env }, webhooks: intake, logger });
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    app.route('/', mountWebhookRoutes(createRouter().basePath('/webhooks') as Router, intake));
    return { app, store, warnings };
  };

  test('without the token or the public URL the route answers 503, stores nothing, and names what is missing', async () => {
    for (const env of [{ PUBLIC_API_URL: API }, { TWILIO_AUTH_TOKEN: TOKEN }, {}]) {
      const { app, store, warnings } = routesFor(env);
      const fields = inbound();
      const res = await post(app, fields, signByHand(URL_CALLED, fields));
      expect(res.status).toBe(503);
      expect(((await res.json()) as { reason: string }).reason).toBe('dependency_unavailable');
      expect(store.rows.size).toBe(0);
      expect(warnings).toHaveLength(1);
    }
  });

  test('with both, the signed reply is taken', async () => {
    const { app, store } = routesFor({ TWILIO_AUTH_TOKEN: TOKEN, PUBLIC_API_URL: API });
    const fields = inbound();
    expect((await post(app, fields, signByHand(URL_CALLED, fields))).status).toBe(200);
    expect(store.rows.size).toBe(1);
  });
});
