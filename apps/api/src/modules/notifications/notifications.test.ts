import { createHmac } from 'node:crypto';
import { describe, expect, spyOn, test } from 'bun:test';
import { SenderError } from '@1minitman/messaging';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger, type Logger } from '../../platform/logger';
import {
  createMemoryWebhookStore,
  createWebhookIntake,
  mountWebhookRoutes,
  pendingRowWebhookQueue,
} from '../../platform/webhooks';
import {
  createNotifications,
  createResendWebhookVendor,
  createTermiiWebhookVendor,
  createTestNotifications,
  type NotificationsEnv,
} from './index';
import { twilioStatusCallbackOf } from './infrastructure/senders';

// Synthetic secrets, made for this file: they sign nothing real.
const RESEND_KEY = Buffer.from('resend-webhook-test-key-000000000');
const RESEND_SECRET = `whsec_${RESEND_KEY.toString('base64')}`;
const TERMII_SECRET = 'termii-secret-key-for-tests-only';
const NOW = new Date('2026-12-06T10:00:00Z');
const seconds = (date: Date) => String(Math.floor(date.getTime() / 1000));

const svixSign = (id: string, timestamp: string, body: string, key = RESEND_KEY) =>
  `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;

const resendRequest = (
  body: string,
  options: { id?: string; at?: Date; signature?: string; omit?: string } = {},
) => {
  const id = options.id ?? 'msg_2abc';
  const timestamp = seconds(options.at ?? NOW);
  const headers = new Headers({
    'svix-id': id,
    'svix-timestamp': timestamp,
    'svix-signature': options.signature ?? svixSign(id, timestamp, body),
  });
  if (options.omit) headers.delete(options.omit);
  return { rawBody: new TextEncoder().encode(body), headers };
};

const bounce = JSON.stringify({
  type: 'email.bounced',
  created_at: '2026-12-06T09:59:58Z',
  data: { email_id: 're_1', to: ['ada@example.test'] },
});

const termiiRequest = (body: string, signature?: string) => ({
  rawBody: new TextEncoder().encode(body),
  headers: new Headers({
    'X-Termii-Signature':
      signature ?? createHmac('sha512', TERMII_SECRET).update(body).digest('hex'),
  }),
});

const receipt = JSON.stringify({
  type: 'outbound',
  id: 'evt-1',
  message_id: 'tm_1',
  receiver: '2348000000000',
  status: 'DND Active on Phone Number',
});

const env = (over: Partial<NotificationsEnv> = {}): NotificationsEnv => ({
  APP_ENV: 'staging',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  RESEND_WEBHOOK_SECRET: '',
  TERMII_API_KEY: '',
  TERMII_SENDER_ID: '',
  TERMII_BASE_URL: '',
  TERMII_SECRET_KEY: '',
  TWILIO_ACCOUNT_SID: '',
  TWILIO_AUTH_TOKEN: '',
  TWILIO_MESSAGING_SERVICE_SID: '',
  TWILIO_FROM_NUMBER: '',
  ...over,
});

const capture = () => {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields?: Record<string, unknown>) =>
      void lines.push({ level: 'warn', message, fields }),
    error: (message: string, fields?: Record<string, unknown>) =>
      void lines.push({ level: 'error', message, fields }),
    child: () => logger,
  } as unknown as Logger;
  return { logger, lines };
};

const intakeWith = (logger: Logger = createLogger('error')) => {
  const store = createMemoryWebhookStore();
  const intake = createWebhookIntake({ store, queue: pendingRowWebhookQueue, logger });
  return { store, intake };
};

describe('/webhooks/resend signature (Svix)', () => {
  const vendor = createResendWebhookVendor({ secret: RESEND_SECRET, now: () => NOW });

  test('a correctly signed event is verified', async () => {
    expect(await vendor.verify(resendRequest(bounce))).toBe(true);
  });

  test('one valid signature among several is enough (secret rotation)', async () => {
    const good = svixSign('msg_2abc', seconds(NOW), bounce);
    const request = resendRequest(bounce, { signature: `v1,AAAA ${good} v2,ignored` });
    expect(await vendor.verify(request)).toBe(true);
  });

  test('a forged Resend webhook is refused', async () => {
    const otherKey = Buffer.from('another-key-entirely-0000000000000');
    const forged = svixSign('msg_2abc', seconds(NOW), bounce, otherKey);
    expect(await vendor.verify(resendRequest(bounce, { signature: forged }))).toBe(false);
  });

  test('a changed body, id or timestamp breaks the signature', async () => {
    const signature = svixSign('msg_2abc', seconds(NOW), bounce);
    const changed = bounce.replace('ada@', 'eve@');
    expect(await vendor.verify(resendRequest(changed, { signature }))).toBe(false);
    expect(await vendor.verify(resendRequest(bounce, { signature, id: 'msg_other' }))).toBe(false);
    const later = new Date(NOW.getTime() + 1000);
    expect(await vendor.verify(resendRequest(bounce, { signature, at: later }))).toBe(false);
  });

  test('a missing header is refused', async () => {
    for (const omit of ['svix-id', 'svix-timestamp', 'svix-signature']) {
      expect(await vendor.verify(resendRequest(bounce, { omit }))).toBe(false);
    }
  });

  test('a signed request outside the five-minute window is refused (replay)', async () => {
    for (const offset of [-301_000, 301_000]) {
      const at = new Date(NOW.getTime() + offset);
      expect(await vendor.verify(resendRequest(bounce, { at }))).toBe(false);
    }
    const inside = new Date(NOW.getTime() - 299_000);
    expect(await vendor.verify(resendRequest(bounce, { at: inside }))).toBe(true);
  });

  test('the event is named by the Svix message id; bounces and complaints are processed', () => {
    expect(vendor.parse(resendRequest(bounce))).toMatchObject({
      eventId: 'msg_2abc',
      eventType: 'email.bounced',
    });
    expect(vendor.handles('email.bounced')).toBe(true);
    expect(vendor.handles('email.complained')).toBe(true);
    expect(vendor.handles('email.opened')).toBe(false);
    expect(vendor.parse(resendRequest('{"data":{}}'))).toBeNull();
  });

  test('a secret that is not a Resend signing secret is refused at start', () => {
    expect(() => createResendWebhookVendor({ secret: 'not-a-secret' })).toThrow(/whsec_/);
    expect(() => createResendWebhookVendor({ secret: 'whsec_' })).toThrow(/whsec_/);
  });
});

describe('/webhooks/termii signature', () => {
  const vendor = createTermiiWebhookVendor({ secretKey: TERMII_SECRET });

  test('a correctly signed receipt is verified, in either letter case', async () => {
    expect(await vendor.verify(termiiRequest(receipt))).toBe(true);
    const upper = createHmac('sha512', TERMII_SECRET).update(receipt).digest('hex').toUpperCase();
    expect(await vendor.verify(termiiRequest(receipt, upper))).toBe(true);
  });

  test('a forged or missing signature is refused', async () => {
    const forged = createHmac('sha512', 'another-secret').update(receipt).digest('hex');
    expect(await vendor.verify(termiiRequest(receipt, forged))).toBe(false);
    expect(await vendor.verify(termiiRequest(receipt.replace('tm_1', 'tm_2')))).toBe(true);
    const signature = createHmac('sha512', TERMII_SECRET).update(receipt).digest('hex');
    expect(await vendor.verify(termiiRequest(receipt.replace('tm_1', 'tm_2'), signature))).toBe(
      false,
    );
    expect(
      await vendor.verify({ rawBody: new TextEncoder().encode(receipt), headers: new Headers() }),
    ).toBe(false);
  });

  test('a receipt is stored once per message and status', () => {
    expect(vendor.parse(termiiRequest(receipt))).toMatchObject({
      eventId: 'tm_1:dnd_active_on_phone_number',
      eventType: 'sms.dnd_active_on_phone_number',
    });
    // P-1038 (L2): no consumer reads a receipt yet, so none is handed to processing.
    expect(vendor.handles('sms.delivered')).toBe(false);
    expect(vendor.parse(termiiRequest('{"status":"Delivered"}'))).toBeNull();
    expect(vendor.parse(termiiRequest('{"message_id":"tm_1","status":" "}'))).toBeNull();
  });

  test('an empty secret key is refused at start', () => {
    expect(() => createTermiiWebhookVendor({ secretKey: '' })).toThrow(/TERMII_SECRET_KEY/);
  });
});

describe('createNotifications()', () => {
  const routes = (intake: ReturnType<typeof intakeWith>['intake']) => {
    const app = createRouter();
    app.onError(errorHandler);
    app.use('*', requestContext(createLogger('error')));
    return mountWebhookRoutes(app, intake);
  };
  const post = (
    app: ReturnType<typeof routes>,
    path: string,
    request: ReturnType<typeof termiiRequest>,
  ) => app.request(path, { method: 'POST', body: request.rawBody, headers: request.headers });

  test('both vendor webhooks go through the intake: stored once, a replay is a duplicate', async () => {
    const { store, intake } = intakeWith();
    createNotifications({
      env: env({ RESEND_WEBHOOK_SECRET: RESEND_SECRET, TERMII_SECRET_KEY: TERMII_SECRET }),
      webhooks: intake,
      logger: createLogger('error'),
    });
    const app = routes(intake);
    const now = new Date();
    const first = await post(app, '/resend', resendRequest(bounce, { at: now }));
    const again = await post(app, '/resend', resendRequest(bounce, { at: now }));
    const sms = await post(app, '/termii', termiiRequest(receipt));
    expect([first.status, again.status, sms.status]).toEqual([200, 200, 200]);
    expect(
      [...store.rows.values()].map((row) => [row.provider, row.eventType, row.status]),
    ).toEqual([
      ['resend', 'email.bounced', 'received'],
      ['termii', 'sms.dnd_active_on_phone_number', 'ignored'],
    ]);
  });

  test('P-1038 L2: a verified Termii receipt is stored as ignored, signature valid, and never handed on', async () => {
    const { store, intake } = intakeWith();
    createNotifications({
      env: env({ TERMII_SECRET_KEY: TERMII_SECRET }),
      webhooks: intake,
      logger: createLogger('error'),
    });
    const res = await post(routes(intake), '/termii', termiiRequest(receipt));
    expect(res.status).toBe(200);
    expect([...store.rows.values()]).toEqual([
      expect.objectContaining({
        provider: 'termii',
        eventId: 'tm_1:dnd_active_on_phone_number',
        signatureValid: true,
        status: 'ignored',
      }),
    ]);
  });

  test('an event type this module does not process is stored as ignored', async () => {
    const { store, intake } = intakeWith();
    createNotifications({
      env: env({ RESEND_WEBHOOK_SECRET: RESEND_SECRET }),
      webhooks: intake,
      logger: createLogger('error'),
    });
    const opened = JSON.stringify({ type: 'email.opened', data: {} });
    const res = await post(routes(intake), '/resend', resendRequest(opened, { at: new Date() }));
    expect(res.status).toBe(200);
    expect([...store.rows.values()][0]?.status).toBe('ignored');
  });

  test('a forged webhook gets 401 and is never processed', async () => {
    const { store, intake } = intakeWith();
    createNotifications({
      env: env({ RESEND_WEBHOOK_SECRET: RESEND_SECRET, TERMII_SECRET_KEY: TERMII_SECRET }),
      webhooks: intake,
      logger: createLogger('error'),
    });
    const app = routes(intake);
    const forged = resendRequest(bounce, { at: new Date(), signature: 'v1,Zm9yZ2Vk' });
    expect((await post(app, '/resend', forged)).status).toBe(401);
    expect((await post(app, '/termii', termiiRequest(receipt, 'ab'.repeat(64)))).status).toBe(401);
    for (const row of store.rows.values()) {
      expect(row).toMatchObject({ signatureValid: false, status: 'ignored' });
    }
  });

  test('P-1038 L9: without a signing secret a vendor answers 503 so it retries, stores nothing, and the missing names are logged', async () => {
    const { store, intake } = intakeWith();
    const { logger, lines } = capture();
    createNotifications({ env: env(), webhooks: intake, logger });
    const app = routes(intake);
    for (const res of [
      await post(app, '/resend', resendRequest(bounce)),
      await post(app, '/termii', termiiRequest(receipt)),
    ]) {
      expect(res.status).toBe(503);
      expect(((await res.json()) as { reason: string }).reason).toBe('dependency_unavailable');
    }
    expect(store.rows.size).toBe(0);
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'messaging webhooks are off: signing secrets not set',
        fields: { missing: ['RESEND_WEBHOOK_SECRET', 'TERMII_SECRET_KEY'] },
      },
    ]);
  });

  test('on a hosted environment a sender without settings refuses and names them', async () => {
    const { intake } = intakeWith();
    const { email, sms } = createNotifications({
      env: env({ RESEND_API_KEY: 're_x' }),
      webhooks: intake,
      logger: capture().logger,
    });
    const failure = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (e: unknown) => e,
      );
    const mail = await failure(email.send({ to: 'ada@example.test', subject: 's', text: 't' }));
    const text = await failure(sms.send({ to: '+2348000000000', body: 't' }));
    expect(mail).toBeInstanceOf(SenderError);
    expect((mail as SenderError).details.missing).toEqual(['EMAIL_FROM']);
    expect((text as SenderError).details.missing).toEqual([
      'TERMII_API_KEY',
      'TERMII_SENDER_ID',
      'TERMII_BASE_URL',
    ]);
  });

  describe('the SMS sender: Termii, else Twilio (GAP-MOD11-18)', () => {
    // Synthetic identifiers in Twilio's formats; nothing is sent by these tests.
    const twilio = {
      TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: 'test-token-never-real',
    };
    const SERVICE = `MG${'1'.repeat(32)}`;
    const smsFor = (over: Partial<NotificationsEnv>) =>
      createNotifications({
        env: env(over),
        webhooks: intakeWith().intake,
        logger: capture().logger,
        consoleOut: () => undefined,
      }).sms;
    const refusal = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (e: unknown) => e as SenderError,
      );

    test('Twilio sends through its Messaging Service when Termii is not set', () => {
      expect(smsFor({ ...twilio, TWILIO_MESSAGING_SERVICE_SID: SERVICE }).provider).toBe('twilio');
      expect(
        smsFor({ APP_ENV: 'production', ...twilio, TWILIO_MESSAGING_SERVICE_SID: SERVICE })
          .provider,
      ).toBe('twilio');
    });

    test('P-1490: with the public URL a Twilio send asks for a status callback there; without it, none', () => {
      expect(twilioStatusCallbackOf({ PUBLIC_API_URL: 'https://api.example.test/' })).toEqual({
        statusCallbackUrl: 'https://api.example.test/webhooks/twilio-status',
      });
      for (const PUBLIC_API_URL of [undefined, '', 'not a url']) {
        expect(twilioStatusCallbackOf({ PUBLIC_API_URL })).toEqual({});
      }
      const sms = smsFor({
        ...twilio,
        TWILIO_MESSAGING_SERVICE_SID: SERVICE,
        PUBLIC_API_URL: 'https://api.example.test',
      });
      expect(sms.provider).toBe('twilio');
    });

    test('outside production a plain number (default or trial sender) will do', () => {
      expect(smsFor({ ...twilio, TWILIO_FROM_NUMBER: '+15005550006' }).provider).toBe('twilio');
    });

    test('production with Twilio selected and no Messaging Service refuses to start', () => {
      for (const over of [{}, { TWILIO_FROM_NUMBER: '+15005550006' }]) {
        expect(() => smsFor({ APP_ENV: 'production', ...twilio, ...over })).toThrow(
          /TWILIO_MESSAGING_SERVICE_SID set; TWILIO_FROM_NUMBER is not accepted there/,
        );
      }
    });

    test('a malformed Twilio setting refuses at start, naming the setting', () => {
      expect(() =>
        smsFor({ ...twilio, TWILIO_ACCOUNT_SID: 'ACwrong', TWILIO_MESSAGING_SERVICE_SID: SERVICE }),
      ).toThrow(/^TWILIO_ACCOUNT_SID must be/);
    });

    test('Twilio partly set on a hosted environment: every send refuses and names what is missing', async () => {
      const onlySid = await refusal(
        smsFor({ TWILIO_ACCOUNT_SID: twilio.TWILIO_ACCOUNT_SID }).send({
          to: '+2348000000000',
          body: 't',
        }),
      );
      expect(onlySid).toMatchObject({
        provider: 'twilio',
        failure: 'not_configured',
        details: { missing: ['TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID'] },
      });
    });

    test('Termii, when set, still sends: Twilio is the fallback until part b', () => {
      expect(
        smsFor({
          TERMII_API_KEY: 'TL_test',
          TERMII_SENDER_ID: 'Test',
          TERMII_BASE_URL: 'https://termii.example.test',
          ...twilio,
          TWILIO_MESSAGING_SERVICE_SID: SERVICE,
        }).provider,
      ).toBe('termii');
    });

    test('never Twilio on local: codes are printed, whatever Twilio settings the file holds', () => {
      expect(
        smsFor({
          APP_ENV: 'local',
          ...twilio,
          TWILIO_MESSAGING_SERVICE_SID: SERVICE,
          TWILIO_FROM_NUMBER: '+15005550006',
        }).provider,
      ).toBe('console');
    });
  });

  test('on local, without vendor keys, messages are printed instead of sent', async () => {
    const { intake } = intakeWith();
    const printed: string[] = [];
    const { email, sms } = createNotifications({
      env: env({ APP_ENV: 'local' }),
      webhooks: intake,
      logger: capture().logger,
      consoleOut: (line) => void printed.push(line),
    });
    expect(email.provider).toBe('console');
    await email.send({ to: 'ada@example.test', subject: 'Code', text: '123456' });
    await sms.send({ to: '+2348000000000', body: '123456' });
    expect(printed).toHaveLength(2);
  });

  test('the console sink writes to standard output by default', async () => {
    const { intake } = intakeWith();
    const { sms } = createNotifications({
      env: env({ APP_ENV: 'local' }),
      webhooks: intake,
      logger: capture().logger,
    });
    const written = spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await sms.send({ to: '+2348000000000', body: 'synthetic' });
      expect(written).toHaveBeenCalledTimes(1);
    } finally {
      written.mockRestore();
    }
  });

  test('with every setting present the real adapters are used', () => {
    const { intake } = intakeWith();
    const { email, sms } = createNotifications({
      env: env({
        RESEND_API_KEY: 're_x',
        EMAIL_FROM: 'Test <no-reply@example.test>',
        TERMII_API_KEY: 'TL_x',
        TERMII_SENDER_ID: 'Test',
        TERMII_BASE_URL: 'https://termii.example.test',
      }),
      webhooks: intake,
      logger: capture().logger,
    });
    expect([email.provider, sms.provider]).toEqual(['resend', 'termii']);
  });

  test('the test module records and sends nothing', async () => {
    const { notifications, emails } = createTestNotifications();
    await notifications.email.send({ to: 'ada@example.test', subject: 's', text: 't' });
    expect(emails).toHaveLength(1);
  });
});
