import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createConsoleEmailSender,
  createConsoleSmsSender,
  createRecordingSenders,
  createResendEmailSender,
  createTermiiSmsSender,
  SenderError,
  unconfiguredEmailSender,
  unconfiguredSmsSender,
} from './index';
import { startLocalVendors } from './testing/local-vendors';

const vendors = startLocalVendors();
afterAll(() => vendors.stop());
beforeEach(() => {
  vendors.requests.length = 0;
});

const API_KEY = 're_test_key_never_real';
const email = createResendEmailSender({
  apiKey: API_KEY,
  from: 'Test <no-reply@example.test>',
  baseUrl: vendors.url,
  timeoutMs: 200,
});
const TERMII_KEY = 'TL_test_key_never_real';
const sms = createTermiiSmsSender({
  apiKey: TERMII_KEY,
  senderId: 'TestSender',
  baseUrl: `${vendors.url}/`,
  timeoutMs: 200,
});

const message = { to: 'ada@example.test', subject: 'Your code', text: 'Code 123456' };
const text = { to: '+2348000000000', body: 'Code 123456' };

const failure = async (work: Promise<unknown>): Promise<SenderError> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof SenderError)) throw new Error('expected a SenderError');
  return error;
};

describe('Resend EmailSender', () => {
  test('posts the message with the key as a bearer token and returns the vendor id', async () => {
    const result = await email.send({
      ...message,
      html: '<p>Code 123456</p>',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
      idempotencyKey: 'notif-1',
    });
    expect(result).toEqual({ provider: 'resend', providerMessageId: expect.any(String) });
    const [request] = vendors.requests;
    expect(request?.path).toBe('/emails');
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request?.headers['idempotency-key']).toBe('notif-1');
    expect(request?.body).toEqual({
      from: 'Test <no-reply@example.test>',
      to: ['ada@example.test'],
      subject: 'Your code',
      text: 'Code 123456',
      html: '<p>Code 123456</p>',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });
  });

  test('an idempotency key that Resend would refuse is refused before any call', async () => {
    await expect(email.send({ ...message, idempotencyKey: 'k'.repeat(257) })).rejects.toThrow(
      /idempotencyKey/,
    );
    expect(vendors.requests).toHaveLength(0);
  });

  test('an empty idempotency key is refused before any call', async () => {
    await expect(email.send({ ...message, idempotencyKey: '' })).rejects.toThrow(/idempotencyKey/);
    expect(vendors.requests).toHaveLength(0);
  });

  test('an accepted answer with an empty id is unavailable: nothing proves it was sent', async () => {
    const emptyId = createResendEmailSender({
      apiKey: API_KEY,
      from: 'Test <no-reply@example.test>',
      timeoutMs: 200,
      fetch: (() => Promise.resolve(Response.json({ id: '' }))) as unknown as typeof fetch,
    });
    expect(await failure(emptyId.send(message))).toMatchObject({
      failure: 'unavailable',
      retryable: true,
    });
  });

  test('a 4xx is rejected and not retryable', async () => {
    vendors.failNext({ kind: 'status', status: 422 });
    const error = await failure(email.send(message));
    expect(error).toMatchObject({ failure: 'rejected', retryable: false, provider: 'resend' });
    expect(error.details.status).toBe(422);
  });

  test('a 429 is rate limited, retryable, and carries Retry-After', async () => {
    vendors.failNext({ kind: 'status', status: 429, retryAfter: '30' });
    const error = await failure(email.send(message));
    expect(error).toMatchObject({ failure: 'rate_limited', retryable: true });
    expect(error.details.retryAfterSeconds).toBe(30);
  });

  test('a 5xx, a timeout, a non-JSON answer and a missing id are unavailable and retryable', async () => {
    for (const behaviour of [
      { kind: 'status', status: 503 },
      { kind: 'slow', delayMs: 600 },
      { kind: 'not_json' },
      { kind: 'no_id' },
    ] as const) {
      vendors.failNext(behaviour);
      const error = await failure(email.send(message));
      expect(error).toMatchObject({ failure: 'unavailable', retryable: true });
    }
  });

  test('a vendor that is not there is unavailable', async () => {
    const offline = createResendEmailSender({
      apiKey: API_KEY,
      from: 'Test <no-reply@example.test>',
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 200,
    });
    expect(await failure(offline.send(message))).toMatchObject({ failure: 'unavailable' });
  });

  test("the caller's signal ends the call", async () => {
    vendors.failNext({ kind: 'slow', delayMs: 600 });
    const error = await failure(email.send(message, { signal: AbortSignal.timeout(20) }));
    expect(error.failure).toBe('unavailable');
  });

  test('vendors.default.timeout_ms is read on every send (P-1005)', async () => {
    let current = 2000;
    let reads = 0;
    const tuned = createResendEmailSender({
      apiKey: API_KEY,
      from: 'Test <no-reply@example.test>',
      baseUrl: vendors.url,
      timeoutMs: () => {
        reads += 1;
        return Promise.resolve(current);
      },
    });
    // A vendor that answers after 100 ms: 2000 ms lets it through, 20 ms does not.
    vendors.failNext({ kind: 'slow', delayMs: 100 });
    expect((await tuned.send(message)).providerMessageId).toMatch(/^re_/);
    current = 20;
    vendors.failNext({ kind: 'slow', delayMs: 100 });
    expect((await failure(tuned.send(message))).failure).toBe('unavailable');
    expect(reads).toBe(2);
  });

  test('rule 23: an error names no recipient, body, key or vendor text', async () => {
    vendors.failNext({ kind: 'status', status: 400 });
    const error = await failure(email.send(message));
    const seen = `${error.message} ${JSON.stringify(error)} ${String(error.cause ?? '')}`;
    for (const secret of ['ada@example.test', '123456', API_KEY, 'refused']) {
      expect(seen).not.toContain(secret);
    }
  });
});

describe('Termii SmsSender', () => {
  test('posts the message in Termii form and returns the vendor id', async () => {
    const result = await sms.send(text);
    expect(result).toEqual({ provider: 'termii', providerMessageId: expect.any(String) });
    const [request] = vendors.requests;
    expect(request?.path).toBe('/api/sms/send');
    expect(request?.body).toEqual({
      api_key: TERMII_KEY,
      to: '2348000000000',
      from: 'TestSender',
      sms: 'Code 123456',
      type: 'plain',
      channel: 'generic',
    });
  });

  test('a number that is not E.164 is refused before any call', async () => {
    for (const to of ['08000000000', '2348000000000', '+0123', 'ada@example.test']) {
      await expect(sms.send({ ...text, to })).rejects.toThrow(/E\.164/);
    }
    expect(vendors.requests).toHaveLength(0);
  });

  test('failures map as for e-mail', async () => {
    vendors.failNext({ kind: 'status', status: 401 });
    expect(await failure(sms.send(text))).toMatchObject({ failure: 'rejected', retryable: false });
    vendors.failNext({ kind: 'status', status: 500 });
    expect(await failure(sms.send(text))).toMatchObject({ failure: 'unavailable' });
    vendors.failNext({ kind: 'no_id' });
    expect(await failure(sms.send(text))).toMatchObject({ failure: 'unavailable' });
  });

  test('rule 23: an error names no number, body, key or vendor text', async () => {
    vendors.failNext({ kind: 'status', status: 400 });
    const error = await failure(sms.send(text));
    const seen = `${error.message} ${JSON.stringify(error)}`;
    for (const secret of ['2348000000000', '123456', TERMII_KEY, 'refused']) {
      expect(seen).not.toContain(secret);
    }
  });
});

describe('sinks', () => {
  test('the console sink prints instead of sending', async () => {
    const lines: string[] = [];
    const out = (line: string) => void lines.push(line);
    const sent = await createConsoleEmailSender(out).send(message);
    await createConsoleSmsSender(out).send(text);
    expect(sent.provider).toBe('console');
    expect(lines[0]).toContain('Code 123456');
    expect(lines[1]).toContain('+2348000000000');
  });

  test('an unconfigured sender fails and names the missing settings: never a silent success', async () => {
    const error = await failure(
      unconfiguredEmailSender('resend', ['RESEND_API_KEY']).send(message),
    );
    expect(error).toMatchObject({ failure: 'not_configured', retryable: false });
    expect(error.message).toContain('RESEND_API_KEY');
    const other = await failure(unconfiguredSmsSender('termii', ['TERMII_API_KEY']).send(text));
    expect(other.failure).toBe('not_configured');
  });

  test('the recording senders keep what was sent', async () => {
    const recording = createRecordingSenders();
    await recording.email.send(message);
    await recording.sms.send(text);
    expect(recording.emails).toEqual([message]);
    expect(recording.texts).toEqual([text]);
  });

  test('a timeout that is not a positive whole number is refused', async () => {
    const bad = createResendEmailSender({
      apiKey: API_KEY,
      from: 'x',
      baseUrl: vendors.url,
      timeoutMs: 0,
    });
    await expect(bad.send(message)).rejects.toThrow(/positive timeout/);
  });
});
