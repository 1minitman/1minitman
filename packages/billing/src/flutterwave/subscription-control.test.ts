import { describe, expect, test } from 'bun:test';
import { FlutterwaveQueryError, FlutterwaveUnavailableError } from './client';
import { createFlutterwaveSubscriptionControl } from './subscription-control';

// P-0522 (TRX-310): re-activating a Flutterwave subscription after a suspension's pause, with a
// fake fetch. Mirrors the client's cancel: integer ids only, and a refused call that the
// customer's active list shows done counts as done.

const TEST_KEY = 'FLWSECK_TEST-not-a-real-key-X';

const recorder = (answer: () => Response) => {
  const calls: string[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    return Promise.resolve(answer());
  }) as typeof fetch;
  return { calls, fetcher };
};

describe('activateSubscription', () => {
  test('a subscription is re-activated by its Flutterwave id; any other id is never sent', async () => {
    const { calls, fetcher } = recorder(() => Response.json({ status: 'success' }));
    const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
    await control.activateSubscription('77');
    await expect(control.activateSubscription('fw-tx:9')).rejects.toBeInstanceOf(
      FlutterwaveQueryError,
    );
    expect(calls).toEqual(['PUT https://api.flutterwave.com/v3/subscriptions/77/activate']);
  });

  test('a refused re-activation of a subscription already active counts as done', async () => {
    const pages = [
      Response.json({ data: [{ id: 12 }], meta: { page_info: { total_pages: 2 } } }),
      Response.json({ data: [{ id: 77 }], meta: { page_info: { total_pages: 2 } } }),
    ];
    const calls: string[] = [];
    const fetcher = ((url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'PUT') return Promise.resolve(new Response('{}', { status: 400 }));
      return Promise.resolve(pages.shift() ?? Response.json({ data: [] }));
    }) as typeof fetch;
    const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
    await control.activateSubscription('77', 'member+x@example.test');
    expect(calls).toEqual([
      'PUT https://api.flutterwave.com/v3/subscriptions/77/activate',
      'GET https://api.flutterwave.com/v3/subscriptions?email=member%2Bx%40example.test&status=active&page=1',
      'GET https://api.flutterwave.com/v3/subscriptions?email=member%2Bx%40example.test&status=active&page=2',
    ]);
  });

  test('refused and not in the active list, the list failing, or no address: the refusal stands', async () => {
    for (const list of [
      () => Response.json({ data: [{ id: 5 }] }),
      () => new Response('', { status: 500 }),
    ]) {
      const control = createFlutterwaveSubscriptionControl({
        secretKey: TEST_KEY,
        fetch: ((_url: string, init?: RequestInit) =>
          Promise.resolve(
            init?.method === 'PUT' ? new Response('', { status: 400 }) : list(),
          )) as typeof fetch,
      });
      await expect(control.activateSubscription('77', 'm@example.test')).rejects.toBeInstanceOf(
        FlutterwaveQueryError,
      );
    }
    const bare = createFlutterwaveSubscriptionControl({
      secretKey: TEST_KEY,
      fetch: recorder(() => new Response('', { status: 400 })).fetcher,
    });
    await expect(bare.activateSubscription('77')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });

  test('no key: unavailable; a network failure: a query error', async () => {
    const none = createFlutterwaveSubscriptionControl({ secretKey: '' });
    await expect(none.activateSubscription('77')).rejects.toBeInstanceOf(
      FlutterwaveUnavailableError,
    );
    const offline = createFlutterwaveSubscriptionControl({
      secretKey: TEST_KEY,
      fetch: (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch,
    });
    await expect(offline.activateSubscription('77')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });
});

describe('the call timeout (P-1005)', () => {
  test('vendors.flutterwave.timeout_ms is read on every call', async () => {
    // Answers 404 after 60 ms unless the call's signal aborts first.
    const aborted: boolean[] = [];
    const slow = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          aborted.push(false);
          resolve(new Response('{}', { status: 404 }));
        }, 60);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          aborted.push(true);
          reject(new Error('aborted'));
        });
      })) as typeof fetch;
    let current = 1000;
    let reads = 0;
    const timeoutMs = () => {
      reads += 1;
      return Promise.resolve(current);
    };
    const control = createFlutterwaveSubscriptionControl({
      secretKey: TEST_KEY,
      fetch: slow,
      timeoutMs,
    });
    // A 404 without an e-mail is refused at once: the point is that it was not aborted.
    await expect(control.activateSubscription('77')).rejects.toMatchObject({ status: 404 });
    current = 20;
    await expect(control.activateSubscription('77')).rejects.toBeInstanceOf(FlutterwaveQueryError);
    expect([reads, aborted]).toEqual([2, [false, true]]);
  });
});
