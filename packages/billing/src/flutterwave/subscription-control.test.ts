import { describe, expect, test } from 'bun:test';
import { FlutterwaveQueryError, FlutterwaveUnavailableError } from './client';
import {
  createFlutterwaveSubscriptionControl,
  FlutterwaveUncheckedError,
} from './subscription-control';

// P-0522 (TRX-310): re-activating a Flutterwave subscription after a suspension's pause, with a
// fake fetch. Integer ids only; the customer's active list is read first and an activation is never
// sent blind (P-1026).

const TEST_KEY = 'FLWSECK_TEST-not-a-real-key-X';

const LIST =
  'GET https://api.flutterwave.com/v3/subscriptions?email=member%2Bx%40example.test&status=active';
const PUT_77 = 'PUT https://api.flutterwave.com/v3/subscriptions/77/activate';

/** A Flutterwave that answers the active list from `pages` and a PUT with `put`. */
const flutterwave = (
  pages: (() => Response)[],
  put = () => Response.json({ status: 'success' }),
) => {
  const calls: string[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (init?.method === 'PUT') return Promise.resolve(put());
    return Promise.resolve((pages.shift() ?? (() => Response.json({ data: [] })))());
  }) as typeof fetch;
  return { calls, fetcher };
};

describe('activateSubscription', () => {
  test('checked first: not in the active list, it is re-activated by its Flutterwave id; any other id is never sent', async () => {
    const { calls, fetcher } = flutterwave([() => Response.json({ data: [{ id: 5 }] })]);
    const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
    await control.activateSubscription('77', 'member+x@example.test');
    await expect(
      control.activateSubscription('fw-tx:9', 'member+x@example.test'),
    ).rejects.toBeInstanceOf(FlutterwaveQueryError);
    expect(calls).toEqual([`${LIST}&page=1`, PUT_77]);
  });

  test('already in the active list (a retry after a lost commit): done, and nothing is sent (P-1026)', async () => {
    const { calls, fetcher } = flutterwave([
      () => Response.json({ data: [{ id: 12 }], meta: { page_info: { total_pages: 2 } } }),
      () => Response.json({ data: [{ id: 77 }], meta: { page_info: { total_pages: 2 } } }),
    ]);
    const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
    await control.activateSubscription('77', 'member+x@example.test');
    expect(calls).toEqual([`${LIST}&page=1`, `${LIST}&page=2`]);
  });

  test('never blind: no address, the list failing or unreachable, or a list too long to read: unchecked, and no PUT (P-1026)', async () => {
    const cases: [string | null, (() => Response)[], FlutterwaveUncheckedError['reason']][] = [
      [null, [], 'no_address'],
      ['member+x@example.test', [() => new Response('', { status: 500 })], 'list_failed'],
      [
        'member+x@example.test',
        Array.from(
          { length: 10 },
          () => () =>
            Response.json({ data: [{ id: 1 }], meta: { page_info: { total_pages: 11 } } }),
        ),
        'list_too_long',
      ],
    ];
    for (const [email, pages, reason] of cases) {
      const { calls, fetcher } = flutterwave(pages);
      const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
      const error = await control.activateSubscription('77', email).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(FlutterwaveUncheckedError);
      expect((error as FlutterwaveUncheckedError).reason).toBe(reason);
      expect(calls).not.toContain(PUT_77);
    }
    const offline = createFlutterwaveSubscriptionControl({
      secretKey: TEST_KEY,
      fetch: (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch,
    });
    await expect(offline.activateSubscription('77', 'm@example.test')).rejects.toBeInstanceOf(
      FlutterwaveUncheckedError,
    );
  });

  test('not in the list and the PUT refused: the refusal stands', async () => {
    const { calls, fetcher } = flutterwave(
      [() => Response.json({ data: [] })],
      () => new Response('', { status: 400 }),
    );
    const control = createFlutterwaveSubscriptionControl({ secretKey: TEST_KEY, fetch: fetcher });
    const error = await control
      .activateSubscription('77', 'member+x@example.test')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FlutterwaveQueryError);
    expect((error as FlutterwaveQueryError).status).toBe(400);
    expect(calls).toEqual([`${LIST}&page=1`, PUT_77]);
  });

  test('no key: unavailable, before anything is sent', async () => {
    const { calls, fetcher } = flutterwave([]);
    const none = createFlutterwaveSubscriptionControl({ secretKey: '', fetch: fetcher });
    await expect(none.activateSubscription('77', 'm@example.test')).rejects.toBeInstanceOf(
      FlutterwaveUnavailableError,
    );
    expect(calls).toEqual([]);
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
    // The active list is read first (P-1026). Its 404 after 60 ms leaves the subscription
    // unchecked; the point is whether that first call was aborted by the timeout read for it.
    await expect(control.activateSubscription('77', 'member@example.test')).rejects.toBeInstanceOf(
      FlutterwaveUncheckedError,
    );
    current = 20;
    await expect(control.activateSubscription('77', 'member@example.test')).rejects.toBeInstanceOf(
      FlutterwaveUncheckedError,
    );
    expect([reads, aborted]).toEqual([2, [false, true]]);
  });
});
