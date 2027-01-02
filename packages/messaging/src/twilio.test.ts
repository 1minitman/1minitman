import { describe, expect, test } from 'bun:test';
import { SenderError } from './ports';
import { createTwilioSmsSender, TWILIO_PERMANENT_CODES, type TwilioConfig } from './twilio';

// Twilio Programmable Messaging through a mocked `fetch` only: nothing leaves the process, no
// .env file is read and no TWILIO_* value of the environment is used. Every identifier below is
// synthetic.
const ACCOUNT = `AC${'0'.repeat(32)}`;
const SERVICE = `MG${'1'.repeat(32)}`;
const TOKEN = 'test-token-never-real';
const MESSAGE = { to: '+447700900123', body: 'Your code is 123456' };

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  form: Record<string, string>;
}

/** A `fetch` that records each call and answers with `reply` (or throws it). */
const mockFetch = (reply: () => Response | Promise<Response>) => {
  const seen: Seen[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      form: Object.fromEntries(new URLSearchParams(String(init?.body ?? '')).entries()),
    });
    return reply();
  }) as typeof fetch;
  return { fetcher, seen };
};

const accepted = () =>
  Response.json({ sid: 'SM0123456789abcdef0123456789abcdef', status: 'queued' }, { status: 201 });
const refused = (status: number, code: number) =>
  Response.json(
    // Twilio's text can quote the number; the sender must never pass it on.
    { code, message: `The 'To' number ${MESSAGE.to} is not valid`, status },
    { status },
  );

const sender = (fetcher: typeof fetch, overrides: Partial<TwilioConfig> = {}) =>
  createTwilioSmsSender({
    accountSid: ACCOUNT,
    authToken: TOKEN,
    sender: { messagingServiceSid: SERVICE },
    timeoutMs: 200,
    fetch: fetcher,
    ...overrides,
  });

const failure = async (work: Promise<unknown>): Promise<SenderError> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof SenderError)) throw new Error('expected a SenderError');
  return error;
};

describe('Twilio SmsSender', () => {
  test('posts a form to the account Messages resource with basic auth and returns the SID', async () => {
    const { fetcher, seen } = mockFetch(accepted);
    const result = await sender(fetcher).send(MESSAGE);
    expect(result).toEqual({
      provider: 'twilio',
      providerMessageId: 'SM0123456789abcdef0123456789abcdef',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`,
    );
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(seen[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from(`${ACCOUNT}:${TOKEN}`).toString('base64')}`,
    );
    // Our own text, through the Messaging Service; no Verify, no From.
    expect(seen[0]?.form).toEqual({
      To: MESSAGE.to,
      Body: MESSAGE.body,
      MessagingServiceSid: SERVICE,
    });
  });

  test('outside production a plain From number can send instead (default or trial sender)', async () => {
    const { fetcher, seen } = mockFetch(accepted);
    await sender(fetcher, { sender: { fromNumber: '+15005550006' } }).send(MESSAGE);
    expect(seen[0]?.form).toEqual({ To: MESSAGE.to, Body: MESSAGE.body, From: '+15005550006' });
  });

  test('P-1490: with a status callback URL each send asks Twilio to report its delivery there', async () => {
    const { fetcher, seen } = mockFetch(accepted);
    const callback = 'https://api.example.test/webhooks/twilio-status';
    await sender(fetcher, { statusCallbackUrl: callback }).send(MESSAGE);
    expect(seen[0]?.form).toEqual({
      To: MESSAGE.to,
      Body: MESSAGE.body,
      MessagingServiceSid: SERVICE,
      StatusCallback: callback,
    });
    for (const bad of ['not a url', 'ftp://api.example.test/x', '']) {
      expect(() => sender(fetcher, { statusCallbackUrl: bad })).toThrow(/status callback/);
    }
  });

  test('a base URL for tests, trailing slashes trimmed', async () => {
    const { fetcher, seen } = mockFetch(accepted);
    await sender(fetcher, { baseUrl: 'http://twilio.test//' }).send(MESSAGE);
    expect(seen[0]?.url).toBe(`http://twilio.test/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
  });

  test('a recipient not in E.164 form is refused before any call', async () => {
    const { fetcher, seen } = mockFetch(accepted);
    await expect(sender(fetcher).send({ ...MESSAGE, to: '07700900123' })).rejects.toThrow(/E\.164/);
    expect(seen).toHaveLength(0);
  });

  test('21608 (trial, unverified recipient) and 21211 (invalid number) are permanent', async () => {
    for (const code of [21608, 21211]) {
      const { fetcher } = mockFetch(() => refused(400, code));
      const error = await failure(sender(fetcher).send(MESSAGE));
      expect(error).toMatchObject({
        provider: 'twilio',
        failure: 'rejected',
        retryable: false,
        details: { status: 400, vendorCode: code },
      });
      expect(error.message).toBe(`twilio send rejected (400, code ${code})`);
      // Twilio's text, which quotes the number, is not kept anywhere on the error.
      expect(JSON.stringify({ ...error, message: error.message })).not.toContain('7700900123');
    }
  });

  test('every listed permanent code is a 4xx rejection', async () => {
    for (const code of TWILIO_PERMANENT_CODES) {
      const { fetcher } = mockFetch(() => refused(code === 20003 ? 401 : 400, code));
      expect(await failure(sender(fetcher).send(MESSAGE))).toMatchObject({
        failure: 'rejected',
        retryable: false,
        details: { vendorCode: code },
      });
    }
  });

  test('429 (20429) is rate limited and retried, after Retry-After when given', async () => {
    const { fetcher } = mockFetch(() =>
      Response.json(
        { code: 20429, message: 'Too Many Requests' },
        {
          status: 429,
          headers: { 'retry-after': '7' },
        },
      ),
    );
    expect(await failure(sender(fetcher).send(MESSAGE))).toMatchObject({
      failure: 'rate_limited',
      retryable: true,
      details: { status: 429, retryAfterSeconds: 7, vendorCode: 20429 },
    });
  });

  test('a 5xx, a timeout or a connection error is unavailable and retried', async () => {
    const outage = mockFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await failure(sender(outage.fetcher).send(MESSAGE))).toMatchObject({
      failure: 'unavailable',
      retryable: true,
      details: { status: 502 },
    });

    // Never answers: only the sender's own timeout ends the call.
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    expect(await failure(sender(hanging, { timeoutMs: 20 }).send(MESSAGE))).toMatchObject({
      failure: 'unavailable',
      retryable: true,
    });

    const down = mockFetch(() => Promise.reject(new TypeError(`connect failed ${TOKEN}`)));
    const error = await failure(sender(down.fetcher).send(MESSAGE));
    expect(error).toMatchObject({ failure: 'unavailable', retryable: true });
    expect(error.message).not.toContain(TOKEN);
  });

  test('an accepted answer without a SID, or not JSON, is unavailable: nothing proves it was sent', async () => {
    for (const reply of [
      () => Response.json({ status: 'queued' }, { status: 201 }),
      () => new Response('ok', { status: 201 }),
    ]) {
      const { fetcher } = mockFetch(reply);
      expect(await failure(sender(fetcher).send(MESSAGE))).toMatchObject({
        failure: 'unavailable',
        retryable: true,
      });
    }
  });

  test('an accepted answer with an empty SID is unavailable', async () => {
    const { fetcher } = mockFetch(() => Response.json({ sid: '' }, { status: 201 }));
    expect(await failure(sender(fetcher).send(MESSAGE))).toMatchObject({
      failure: 'unavailable',
      retryable: true,
    });
  });

  test('a configuration that could never send is refused at creation, naming the setting only', () => {
    const { fetcher } = mockFetch(accepted);
    const cases: [Partial<TwilioConfig>, RegExp][] = [
      [{ accountSid: 'ACnot-a-sid' }, /^TWILIO_ACCOUNT_SID must be/],
      [{ authToken: '' }, /^TWILIO_AUTH_TOKEN is empty$/],
      [{ sender: { messagingServiceSid: 'MGshort' } }, /^TWILIO_MESSAGING_SERVICE_SID must be/],
      [{ sender: { fromNumber: '5550006' } }, /^TWILIO_FROM_NUMBER must be in E\.164 form$/],
    ];
    for (const [overrides, expected] of cases) {
      expect(() => sender(fetcher, overrides)).toThrow(expected);
    }
    try {
      sender(fetcher, { accountSid: 'ACsecret-looking-value' });
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-looking-value');
    }
  });
});
